# Roadmap

| Phase | Status |
| --- | --- |
| 1. CLI foundation | Done |
| 2. Devices and emulators | Done |
| 3. Development workflows | Done, except scrcpy |
| 4. Signing | Done |
| 5. Agent integration | Started: command schemas |
| 6. Desktop application | Not started |
| 7. Distribution | Started: standalone builds, CI |

## Next

**Phase 5.** UI hierarchy inspection and the MCP server. Commands already carry the schemas and the destructive flag it needs.

**Phase 6.** `macaron rpc --stdio`, then the Vue and Tauri application.

**Phase 7.** Shell completions, installers, code signing and notarisation, release workflow, Google Play publishing.

**Later.** Mirroring and recording the screen with scrcpy as an optional tool.

## What has been tested

With real tools, on Linux x64 (Debian 12), using platform-tools 37.0.3, emulator 37.3.10 and command-line tools 24.0:

- The complete workflow in `scripts/e2e.ts` on emulators running Android 11 (API 30) and Android 15 (API 35): apps, logs, input,
  files, ports, building and running a Gradle project, unit and instrumented tests, and signing and installing a release.
- `setup` on an empty home directory, including an interrupted download that was resumed.
- `java install` with Temurin 21. `sdk search`, `install`, `update` and `uninstall`, with the Android CLI and with the
  `sdkmanager` of command-line tools 19.0.
- Creating, configuring, cloning, starting, stopping, rebooting, resetting and deleting emulators, cancelling a boot, and boot
  timeouts. All in software emulation, as the machine had no KVM.
- Saving, listing and deleting snapshots.
- Gradle 9.9.4 with Android Gradle Plugin 9.5.3: flavours, a library module, APKs, bundles, failing builds and tests, cancelling.
- A Capacitor 8 project: discovery, build and launch.
- Installing `.aab` and `.apks` files with bundletool 1.18.3.
- Following logs across an app restart, and watching devices.
- The prompts, through a pseudo-terminal.
- Signing keys in JKS and PKCS12 keystores, with passwords in GNOME Keyring, and without any credential store.

Only against simulated tools (`packages/cli/test/integration`):

- Physical devices, including unauthorised and offline ones.
- `device connect` and `device pair`, installing split APKs, and choosing among APKs split by architecture.
- Loading a snapshot. The real emulator failed to do so on the test machine, which has no hardware acceleration. That Macaron
  reports this failure was tested with it.

Not at all:

- macOS and Windows. Paths, discovery and starting `.bat` files on Windows have unit tests, which ran on Linux.
- Emulators with hardware acceleration or a window.
- Building React Native, Flutter and Cordova projects. Finding them has unit tests.
- The CI workflow.
