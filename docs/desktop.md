# Desktop application

A window for what the command line does: devices, emulators, apps, logs, files, ports, builds, signing keys and SDK packages. It uses the
same configuration, so an alias or a key made in one is there in the other. Neither needs the other to be installed.

## Getting around

| | |
| --- | --- |
| Current device | At the top left, and on the pages it matters for. Applications, logs, files and ports are those of this device |
| Search or run | `Ctrl K`, or `⌘K` on macOS. Starts emulators, launches apps, switches devices, goes anywhere |
| Pages | `Ctrl 1` to `Ctrl 9`. `Ctrl ,` opens the settings, and `Ctrl F` goes to the search field of a page |
| Dropping files | Installs `.apk`, `.aab` and `.apks` files. On the Files page it copies them to the folder shown, and on the Signing page it checks their signature |

What takes longer appears at the bottom left, with its progress and a button to cancel it. Closing the window cancels it as well. An
emulator that has started keeps running.

- **Devices** shows the screen of the device. Click, hold and drag as you would with a finger. Before Android 12, a gesture only
  arrives once it is complete, as a tap, a straight swipe or a long press. The screen is live video
  from the recorder that is part of Android. Where that or the web view cannot do it, it is made of screenshots, which takes most phones a
  second or more for each.
  The menu next to it records a video, and opens the device in [scrcpy](https://github.com/Genymobile/scrcpy), which is as fast as the
  device itself, if that is installed.
  A phone that was disconnected stays hidden, even though ADB keeps connecting to paired ones, until you choose **Use again**.
- **Logs** keeps the last 50,000 entries. In the search field, `tag:Name` looks at the tag, and `-word` leaves out entries. Choosing an app
  follows it across restarts.
- **Builds** remembers the projects you add. What runs there goes on while you look at other pages. The last build of each variant is
  offered for as long as its files are there, and can be run again without building. Compile errors and failed tests are listed, and the complete output of Gradle is a click away.
- **Signing** asks for passwords when they are needed. They go straight to the backend, and are not kept in the window.

Anything that deletes something first tells what it is about to do.

A new version is announced at the bottom left. **Install and restart** downloads it and puts it in place of the old one, and asks first if
that would cancel something. **Settings** has a button to look for one, and turns off looking by itself.

## Building it

[Releases](getting-started.md) have it ready to install. Building it takes Node.js 24, [Rust](https://rustup.rs) and, depending on the system:

- **Linux**: WebKitGTK 4.1. On Debian and Ubuntu:
  `sudo apt install libwebkit2gtk-4.1-dev build-essential libssl-dev librsvg2-dev libayatana-appindicator3-dev`
- **macOS**: the command-line tools of Xcode, `xcode-select --install`
- **Windows**: the C++ build tools of Visual Studio. WebView2 is part of Windows 11, and the installer adds it where it is missing

```bash
npm install
npm run desktop:build       # installers in packages/desktop/src-tauri/target/release/bundle
```

To work on it:

```bash
npm run build
cd packages/desktop
MACARON_BACKEND="$PWD/../cli/dist/bin.js" npx tauri dev
```

## How it is built

```text
Vue frontend  ── messages ──  Rust shell  ── stdin and stdout ──  macaron rpc --stdio  ──  adb, emulator, Gradle, …
```

The application comes with the standalone `macaron`, so it needs no Node.js. That is most of its size. The Rust part only starts
and stops that process, passes on messages without reading them, and offers file dialogs. The messages are described in
[`protocol.ts`](../packages/cli/src/protocol.ts), and what can be called in [`methods.ts`](../packages/cli/src/methods.ts).

The frontend shows text from devices, so it is treated as the part that could be attacked:

- It loads nothing from the network, and its content security policy only allows the scripts it comes with.
- It cannot start programs, and has no access to files of its own. [Its permissions](../packages/desktop/src-tauri/capabilities/main.json)
  are two commands to talk to the backend, three to update the application, file dialogs, showing a file in the file manager, and opening
  pages of developer.android.com and of the releases of Macaron.
- It can start an update, but not choose one. The Rust part only takes them from the releases of Macaron, and only installs a newer version
  that was signed, as that version, with the [key](releasing.md#updates-of-the-application) it knows.
- The backend has no method to run a shell or arbitrary tools, and does not destroy anything that was not confirmed.
- Those methods do include copying files to and from devices, building projects and signing. Someone who controls the frontend could use
  them. The confirmation protects against mistakes, not against that.

If the backend crashes, the window says so and why, and can start it again. Closing the window gives it five seconds to cancel what it is doing.
