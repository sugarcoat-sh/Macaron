//! Where the backend is, and the environment it runs in.

use std::process::Command;
use std::{env, io};

/// The `macaron` that is next to the application.
pub fn backend_command() -> io::Result<Command> {
    #[cfg(debug_assertions)]
    let replacement = env::var_os("MACARON_BACKEND").map(std::path::PathBuf::from);
    #[cfg(not(debug_assertions))]
    let replacement = None;
    let program = match replacement {
        Some(program) => program,
        None => env::current_exe()?.with_file_name(format!("macaron{}", env::consts::EXE_SUFFIX)),
    };
    let mut command = Command::new(program);
    command.args(["rpc", "--stdio"]);
    // The directory an application is started in means nothing, and must not be taken for a project.
    if let Some(home) = env::home_dir() {
        command.current_dir(home);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(target_os = "macos")]
    command.envs(shell::variables());
    Ok(command)
}

/// macOS starts applications without what the user set up in their shell, such as the Node.js that React Native builds need.
#[cfg(any(target_os = "macos", all(test, unix)))]
mod shell {
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    const NAMES: [&str; 4] = ["PATH", "ANDROID_HOME", "ANDROID_SDK_ROOT", "JAVA_HOME"];
    const MARKER: &str = "--macaron-environment--";

    #[cfg(target_os = "macos")]
    pub fn variables() -> Vec<(String, String)> {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
        ask(&shell, Duration::from_secs(5)).unwrap_or_default()
    }

    /// Startup files can print anything, and can take forever.
    pub(super) fn ask(shell: &str, timeout: Duration) -> Option<Vec<(String, String)>> {
        let mut child = Command::new(shell)
            .args(["-l", "-i", "-c", &format!("echo {MARKER}; /usr/bin/env")])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let mut stdout = child.stdout.take()?;
        let (sender, receiver) = mpsc::channel();
        thread::spawn(move || {
            let mut output = Vec::new();
            let _ = stdout.read_to_end(&mut output);
            let _ = sender.send(output);
        });
        let output = receiver.recv_timeout(timeout);
        let _ = child.kill();
        let _ = child.wait();
        Some(parse(&String::from_utf8_lossy(&output.ok()?)))
    }

    pub(super) fn parse(output: &str) -> Vec<(String, String)> {
        let (_, variables) = output.rsplit_once(MARKER).unwrap_or_default();
        variables
            .lines()
            .filter_map(|line| line.split_once('='))
            .filter(|(name, value)| NAMES.contains(name) && !value.is_empty())
            .map(|(name, value)| (name.to_owned(), value.to_owned()))
            .collect()
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::shell::{ask, parse};
    use std::time::{Duration, Instant};

    #[test]
    fn takes_only_what_is_needed() {
        let output = "PATH=/greeting\nWelcome!\n--macaron-environment--\nPATH=/a:/b=c\nTOKEN=secret\nJAVA_HOME=\nANDROID_HOME=/sdk\n";
        assert_eq!(
            parse(output),
            [("PATH".into(), "/a:/b=c".into()), ("ANDROID_HOME".into(), "/sdk".into())]
        );
        assert_eq!(parse("no marker"), []);
    }

    #[test]
    fn asks_a_shell() {
        let variables = ask("/bin/bash", Duration::from_secs(10)).unwrap();
        assert!(variables.iter().any(|(name, value)| name == "PATH" && value.contains("/bin")));
        assert_eq!(ask("/nonexistent", Duration::from_secs(10)), None);
    }

    #[test]
    fn does_not_wait_forever() {
        // Takes the arguments of a shell and does not end.
        let directory = std::env::temp_dir().join(format!("macaron-shell-{}", std::process::id()));
        std::fs::write(&directory, "#!/bin/sh\nexec sleep 60\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700)).unwrap();
        let start = Instant::now();
        assert_eq!(ask(directory.to_str().unwrap(), Duration::from_millis(200)), None);
        assert!(start.elapsed() < Duration::from_secs(5));
        std::fs::remove_file(&directory).unwrap();
    }
}
