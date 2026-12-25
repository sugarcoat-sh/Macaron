# Roadmap

| Phase | Status |
| --- | --- |
| 1. CLI foundation | Done |
| 2. Devices and emulators | Done |
| 3. Development workflows | Done |
| 4. Signing | Done |
| 5. Agent integration | Done |
| 6. Desktop application | Done |
| 7. Distribution | Done. Released on GitHub and npm, not in a Homebrew tap yet |

## Next

**A Homebrew tap**, so that `brew install` works.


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
- Finding and tapping elements on the screen.
- The desktop app: every page, tapping on the screen, both themes. Its live video, including turning the device, and its screen off and on.
- Dragging and holding while it happens, on Android 15: the app gets every step, and the finger is lifted when the connection is cut.
- The MCP server with the official client, on both generations of the protocol, building and using an app.
- The prompts, and tab completion in bash, zsh and fish, through a pseudo-terminal.
- Signing keys in JKS and PKCS12 keystores, with passwords in GNOME Keyring, and without any credential store.

On macOS and Windows, by CI on every push:

- Unit tests, `java install` and `setup` against simulated servers, and the standalone build.
- Building a Gradle project, and creating keys, signing and verifying with the real tools.
- Storing passwords in the macOS Keychain and the Windows Credential Manager.
- On macOS also every command against simulated tools, and tab completion in zsh and bash.

Updates, by CI: the standalone command replaces itself with a newer build on every push, on Linux, macOS and Windows. Started by hand, so
does the packaged desktop app, on those and on both kinds of Mac. Both get the new version from a server on the same computer, and the app's
is signed with a key made for the test. Going from one release on GitHub to the next, and updating with npm, have not been tried for real.

By the release workflow: signing with a Developer ID and notarisation, on Apple silicon and Intel.

On a Mac with Apple silicon and an emulator running Android 16 (API 36) with hardware acceleration: `setup`, `run`, the device
commands, saving, listing, loading and deleting snapshots, finding and tapping elements, recording the screen,
tab completion in zsh, and signing. The
desktop app was built, started, quit, and recovered from a crash there, and `install.sh` tried, but nobody has looked through its
pages on a Mac yet.

With a phone running Android 17 over Wi-Fi, from a Mac: listing it once although ADB had two connections to it, and its screen as live
video, which the web view of macOS decodes without falling behind. Hardly anything moved on the screen, so that says little about speed.

Only against simulated tools (`packages/cli/test/integration`):

- Everything else about physical devices, including unauthorised and offline ones.
- Publishing to Google Play. The simulated server follows Google's documentation. Neither a real account nor a real app was used.
- `device connect` and `device pair`, installing split APKs, and choosing among APKs split by architecture.

Not at all:

- Emulators and devices on Windows. The desktop app is only built, started and updated there.
- Mirroring with scrcpy beyond starting and ending it. The emulator without hardware acceleration gives it no picture.
- Signing on Windows. The builds are not signed.
- Building React Native, Flutter and Cordova projects. Finding them has unit tests.
