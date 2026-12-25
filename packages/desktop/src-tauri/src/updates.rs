//! Updating the application itself, from the releases on GitHub.
//!
//! The frontend can ask for this, but has no say in what is installed: where updates come from, and the key that they have to
//! be signed with, are part of the application. See `plugins.updater` in `tauri.conf.json`.

use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::utils::config::BundleType;
use tauri::utils::platform::bundle_type;
use tauri::{AppHandle, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::Session;

/// A server that says nothing for this long is not going to.
const STALLED: Duration = Duration::from_secs(30);

/// The update that was found last, and its verified contents once those are here.
#[derive(Default)]
pub struct Updates {
    found: Mutex<Option<Update>>,
    downloaded: Mutex<Option<(Update, Vec<u8>)>>,
}

#[derive(Serialize)]
pub struct Available {
    version: String,
    /// Packages of a Linux distribution belong to its package manager.
    installable: bool,
}

/// Looks for a newer version.
#[tauri::command]
pub async fn update_check(app: AppHandle, updates: State<'_, Updates>) -> Result<Option<Available>, String> {
    let key = app.config().plugins.0.get("updater").and_then(|config| config["pubkey"].as_str());
    if tauri::is_dev() || key.is_none_or(str::is_empty) {
        return Err("This build does not get updates.".into());
    }
    let updater = app
        .updater_builder()
        .configure_client(|client| client.connect_timeout(STALLED).read_timeout(STALLED))
        .build()
        .map_err(|error| error.to_string())?;
    let update = updater.check().await.map_err(|error| error.to_string())?;
    let available = update
        .as_ref()
        .map(|update| Available { version: update.version.clone(), installable: installable(bundle_type()) });
    *updates.found.lock().map_err(|error| error.to_string())? = update;
    Ok(available)
}

fn installable(bundle: Option<BundleType>) -> bool {
    matches!(bundle, Some(BundleType::App | BundleType::Dmg | BundleType::Nsis | BundleType::AppImage))
}

/// Downloads the update that was found, and checks its signature. Reports how much of it is there, in percent.
#[tauri::command]
pub async fn update_download(updates: State<'_, Updates>, progress: Channel<u64>) -> Result<(), String> {
    let found = updates.found.lock().map_err(|error| error.to_string())?.clone();
    let update = found.ok_or("There is no update to download.")?;
    let mut received = 0;
    let mut reported = None;
    let contents = update
        .download(
            |length, total| {
                received += length as u64;
                let percent = total.filter(|total| *total > 0).map(|total| received * 100 / total);
                if percent != reported {
                    reported = percent;
                    // Fails once the page is gone. Nobody is left to tell, then.
                    percent.map(|percent| progress.send(percent));
                }
            },
            || {},
        )
        .await
        .map_err(|error| error.to_string())?;
    *updates.downloaded.lock().map_err(|error| error.to_string())? = Some((update, contents));
    Ok(())
}

/// Replaces the application with what was downloaded, and starts it again. Only returns if that fails.
#[tauri::command(async)]
pub fn update_install(
    app: AppHandle,
    updates: State<'_, Updates>,
    session: State<'_, Session>,
) -> Result<(), String> {
    let downloaded = updates.downloaded.lock().map_err(|error| error.to_string())?.take();
    let (update, contents) = downloaded.ok_or("There is no update to install.")?;
    // Windows does not replace programs that are running, and this one leaves without a goodbye there.
    session.stop();
    update.install(contents).map_err(|error| error.to_string())?;
    app.restart()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leaves_packages_to_the_package_manager() {
        assert!(installable(Some(BundleType::AppImage)));
        assert!(!installable(Some(BundleType::Deb)));
        assert!(!installable(Some(BundleType::Rpm)));
        // Something that was built, but not packaged.
        assert!(!installable(None));
    }
}
