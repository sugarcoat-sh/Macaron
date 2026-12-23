//! The life of a `macaron rpc` process. What it says is passed on unread, one line at a time.

use std::collections::VecDeque;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;

/// Far more than any request needs.
const MESSAGE_LIMIT: usize = 1024 * 1024;
/// Lines of stderr to keep, to explain a crash.
const DIAGNOSTIC_LINES: usize = 50;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Event {
    /// One message, with its line break.
    Message { text: String },
    /// The process ended. There are no more events after this one.
    Exited { code: Option<i32>, diagnostics: String },
}

pub struct Backend {
    /// Closing this tells the process to end.
    stdin: Option<ChildStdin>,
    child: Arc<Mutex<Child>>,
}

impl Backend {
    pub fn start(mut command: Command, on_event: impl Fn(Event) + Send + 'static) -> io::Result<Self> {
        let mut child =
            command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().ok_or(io::ErrorKind::BrokenPipe)?;
        let stderr = child.stderr.take().ok_or(io::ErrorKind::BrokenPipe)?;
        let child = Arc::new(Mutex::new(child));

        let diagnostics = thread::spawn(move || last_lines(stderr));
        let process = Arc::clone(&child);
        thread::spawn(move || {
            let mut stdout = BufReader::new(stdout);
            let mut line = Vec::new();
            // Whole lines, as a chunk could end in the middle of a character.
            while matches!(stdout.read_until(b'\n', &mut line), Ok(length) if length > 0) {
                on_event(Event::Message { text: String::from_utf8_lossy(&line).into_owned() });
                line.clear();
            }
            let code = wait(&process, None).and_then(|status| status.code());
            on_event(Event::Exited { code, diagnostics: diagnostics.join().unwrap_or_default() });
        });
        Ok(Self { stdin, child })
    }

    pub fn send(&mut self, message: &str) -> io::Result<()> {
        let message = message.trim_end_matches('\n');
        if message.len() > MESSAGE_LIMIT || message.contains('\n') {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "This is not one message."));
        }
        let stdin = self.stdin.as_mut().ok_or(io::ErrorKind::BrokenPipe)?;
        stdin.write_all(message.as_bytes())?;
        stdin.write_all(b"\n")?;
        stdin.flush()
    }

    /// Lets the process cancel what it is doing and clean up. Kills it if that takes too long.
    pub fn stop(mut self, timeout: Duration) {
        drop(self.stdin.take());
        if wait(&self.child, Some(timeout)).is_none()
            && let Ok(mut child) = self.child.lock()
        {
            let _ = child.kill();
        }
    }
}

/// Waits without holding the lock, so that the process can be killed meanwhile.
fn wait(child: &Mutex<Child>, timeout: Option<Duration>) -> Option<std::process::ExitStatus> {
    let start = Instant::now();
    loop {
        match child.lock().ok()?.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) => {}
            Err(_) => return None,
        }
        if timeout.is_some_and(|timeout| start.elapsed() > timeout) {
            return None;
        }
        thread::sleep(Duration::from_millis(20));
    }
}

fn last_lines(stream: impl Read) -> String {
    let mut lines = VecDeque::new();
    let mut stream = BufReader::new(stream);
    let mut line = Vec::new();
    while matches!(stream.read_until(b'\n', &mut line), Ok(length) if length > 0) {
        if lines.len() == DIAGNOSTIC_LINES {
            lines.pop_front();
        }
        lines.push_back(String::from_utf8_lossy(&line).into_owned());
        line.clear();
    }
    lines.into_iter().collect::<String>().trim().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{Receiver, channel};

    fn start(program: &str, arguments: &[&str]) -> (Backend, Receiver<Event>) {
        let (sender, events) = channel();
        let mut command = Command::new(program);
        command.args(arguments);
        let backend = Backend::start(command, move |event| drop(sender.send(event))).unwrap();
        (backend, events)
    }

    fn next(events: &Receiver<Event>) -> Event {
        events.recv_timeout(Duration::from_secs(10)).unwrap()
    }

    #[test]
    fn a_missing_program_is_an_error() {
        assert!(Backend::start(Command::new("/nonexistent/macaron"), |_| {}).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn passes_messages_both_ways_until_stopped() {
        let (mut backend, events) = start("cat", &[]);
        backend.send("{\"text\":\"höhö 🍪\"}").unwrap();
        backend.send("{}\n").unwrap();
        assert_eq!(next(&events), Event::Message { text: "{\"text\":\"höhö 🍪\"}\n".into() });
        assert_eq!(next(&events), Event::Message { text: "{}\n".into() });
        backend.stop(Duration::from_secs(10));
        assert_eq!(next(&events), Event::Exited { code: Some(0), diagnostics: String::new() });
    }

    #[cfg(unix)]
    #[test]
    fn refuses_what_is_not_one_message() {
        let (mut backend, _events) = start("cat", &[]);
        assert!(backend.send("{}\n{}").is_err());
        assert!(backend.send(&"x".repeat(MESSAGE_LIMIT + 1)).is_err());
        backend.stop(Duration::from_secs(10));
    }

    #[cfg(unix)]
    #[test]
    fn explains_a_crash() {
        let (_backend, events) = start("sh", &["-c", "seq 1 100 >&2; echo oops >&2; exit 3"]);
        let Event::Exited { code, diagnostics } = next(&events) else { panic!("expected an exit") };
        assert_eq!(code, Some(3));
        assert!(diagnostics.ends_with("100\noops"));
        assert_eq!(diagnostics.lines().count(), DIAGNOSTIC_LINES);
    }

    #[cfg(windows)]
    #[test]
    fn explains_a_crash() {
        let (_backend, events) = start("cmd", &["/c", "echo oops 1>&2 & exit 3"]);
        assert_eq!(next(&events), Event::Exited { code: Some(3), diagnostics: "oops".into() });
    }

    #[cfg(unix)]
    #[test]
    fn kills_a_process_that_does_not_end() {
        let (backend, events) = start("sleep", &["60"]);
        let start = Instant::now();
        backend.stop(Duration::from_millis(100));
        assert_eq!(next(&events), Event::Exited { code: None, diagnostics: String::new() });
        assert!(start.elapsed() < Duration::from_secs(5));
    }
}
