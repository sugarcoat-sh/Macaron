fn main() {
    // Commands named here are only available where a capability allows them.
    let manifest = tauri_build::AppManifest::new().commands(&["backend_start", "backend_send"]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("could not prepare the build");
}
