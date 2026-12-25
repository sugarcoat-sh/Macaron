//! The window around the web frontend, and the process that does the work.
//!
//! The frontend cannot start programs or read files. It can talk to the `macaron rpc` that comes with the application, whose
//! methods are fixed, open file dialogs, show a file in the file manager, and update the application to the latest release.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backend;
mod environment;
mod updates;

use std::sync::Mutex;
use std::time::Duration;

use backend::{Backend, Event};
use tauri::ipc::Channel;
use tauri::{RunEvent, State};

#[derive(Default)]
struct Session(Mutex<Option<Backend>>);

impl Session {
    /// Ends the backend, if there is one.
    fn stop(&self) {
        let backend = self.0.lock().ok().and_then(|mut session| session.take());
        if let Some(backend) = backend {
            backend.stop(STOP_TIMEOUT);
        }
    }
}

/// Starts the backend, replacing the one from before the page was reloaded or the backend crashed.
#[tauri::command(async)]
fn backend_start(session: State<'_, Session>, events: Channel<Event>) -> Result<(), String> {
    let mut session = session.0.lock().map_err(|error| error.to_string())?;
    if let Some(previous) = session.take() {
        previous.stop(STOP_TIMEOUT);
    }
    let command = environment::backend_command().map_err(|error| error.to_string())?;
    // Sending fails once the page is gone. Nobody is left to tell, then.
    let backend = Backend::start(command, move |event| drop(events.send(event)))
        .map_err(|error| format!("Could not start the backend: {error}"))?;
    *session = Some(backend);
    Ok(())
}

/// Passes on one message of the protocol.
#[tauri::command(async)]
fn backend_send(session: State<'_, Session>, message: String) -> Result<(), String> {
    let mut session = session.0.lock().map_err(|error| error.to_string())?;
    let backend = session.as_mut().ok_or("The backend is not running.")?;
    backend.send(&message).map_err(|error| error.to_string())
}

/// How long the backend has to cancel what it is doing.
const STOP_TIMEOUT: Duration = Duration::from_secs(5);

/// Mac users look for settings in the menu named after the application.
#[cfg(target_os = "macos")]
fn add_settings_to_menu(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::Emitter;
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};

    let menu = Menu::default(app)?;
    if let Some(about) = menu.items()?.first().and_then(|item| item.as_submenu()) {
        let settings = MenuItem::with_id(app, "settings", "Settings…", true, Some("Cmd+,"))?;
        about.insert_items(&[&settings, &PredefinedMenuItem::separator(app)?], 2)?;
    }
    app.set_menu(menu)?;
    app.on_menu_event(|app, event| {
        if event.id() == "settings" {
            let _ = app.emit("open-settings", ());
        }
    });
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Session::default())
        .manage(updates::Updates::default())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            add_settings_to_menu(app.handle())?;
            let _ = app;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            backend_start,
            backend_send,
            updates::update_check,
            updates::update_download,
            updates::update_install,
        ])
        .build(tauri::generate_context!())
        .expect("could not start the application")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                use tauri::Manager;
                app.state::<Session>().stop();
            }
        });
}
