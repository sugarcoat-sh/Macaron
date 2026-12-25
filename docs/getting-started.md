# Getting started

## Install

**macOS and Linux**, for the current user, without Node.js:

```bash
curl -fsSL https://raw.githubusercontent.com/sugarcoat-sh/Macaron/main/scripts/install.sh | sh
```

It puts one file in `~/.local/bin`, after comparing its checksum with that of the release. `MACARON_INSTALL_DIR` changes where,
`MACARON_VERSION` which version. To remove it, delete the file.

**Windows**: download `macaron-windows-x64.zip` from the [releases](https://github.com/sugarcoat-sh/Macaron/releases), unpack it, and
add the directory to your `PATH`.

**With Node.js** 24 or newer: `npm install --global @sugarcoat.sh/macaron`

**The desktop application** is on the releases page too, and brings its own copy of the command line tool. See
[its guide](desktop.md).

### Updating

`macaron update` replaces the command with the newest version, or lets npm do so if that installed it. Once a day, a command that runs in a
terminal looks for a new version in the background, and the next one mentions it. Scripts, CI and `--json` never do.

The desktop application looks once a day too, and offers to install what it finds. It never does so by itself. The `.deb` and `.rpm`
packages only tell about it: download and install the new one.

Both ask GitHub, or npm, which version is the newest, and send nothing about you or your projects. To turn it off for both:

```bash
macaron config set updates.check false
```

### From source

```bash
git clone https://github.com/sugarcoat-sh/Macaron.git && cd Macaron
npm install
npm run build
npm link --workspace @sugarcoat.sh/macaron      # puts "macaron" on your PATH
```

`npm run standalone` builds a single file in `build/standalone` that needs no Node.js.

## From nothing to a running app

```bash
macaron setup
```

This finds the Android SDK and Java you have, and installs what is missing, which can be several gigabytes. It asks you to accept
Google's licence. Interrupted? Run it again.

```bash
macaron emulator create pixel-9 --profile pixel_9
macaron emulator start pixel-9 --wait
```

Now go to your Android project, or that of a Capacitor, React Native, Flutter or Cordova app:

```bash
cd my-app
macaron run                                     # builds, installs and launches it
macaron logs --app com.example.app --follow
```

With a phone instead of an emulator: turn on **USB debugging** in its developer options, connect it, and confirm the question on its
screen. `macaron device list` then shows it as ready. If several devices are connected, `macaron device use` chooses one for good.

## Next

```bash
macaron completion install                      # Tab completes commands, devices, apps and keys
macaron config init                             # remember the module and variant for your team
macaron doctor                                  # if something does not work
```

- [Emulators](emulators.md), [signing](signing.md) and [publishing](publishing.md)
- [Every command](cli.md), or `macaron <command> --help`
- [Coding agents](agents.md) and [CI](ci.md)

## What it works with

| | Versions |
| --- | --- |
| Systems | macOS 13.5 or newer on Apple silicon and Intel. Windows 10 or newer, and Linux with glibc 2.28 or newer, on x64. Google has no Android SDK for Linux on ARM |
| Devices | Tested on Android 11, 15 and 16. Nothing is known to fail on others |
| Projects | Any with a Gradle wrapper. Tested with Gradle 9.9 and Android Gradle Plugin 9.5 |
| Java | 17 or newer runs the Android tools. Your project may need a particular version |
| SDK | Command-line tools 19 or newer |

[What has been tested](roadmap.md#what-has-been-tested) says how, and what has not.
