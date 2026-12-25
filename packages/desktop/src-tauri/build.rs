fn main() {
    // Commands named here are only available where a capability allows them.
    let commands = &["backend_start", "backend_send", "update_check", "update_download", "update_install"];
    let manifest = tauri_build::AppManifest::new().commands(commands);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("could not prepare the build");
}
