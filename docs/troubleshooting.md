# Troubleshooting

Start with `macaron doctor`. It checks everything Macaron depends on, and says how to fix what is wrong. Adding `--verbose` to a command
shows the details of an error.

## Devices

**The phone is not listed.** Use a cable that carries data, turn on **USB debugging** in the developer options, and unlock the phone. On
Windows, some phones need the USB driver of their manufacturer. On Linux, install `android-sdk-platform-tools-common` or the udev rules
of your distribution.

**`DEVICE_UNAUTHORIZED`.** The phone asks whether to trust this computer. If no question appears, choose **Revoke USB debugging
authorisations** in the developer options, and connect it again.

**`MULTIPLE_DEVICES`.** Macaron does not guess. Add `--device`, or choose one for good with `macaron device use`.

**Devices come and go, or `ADB_SERVER_FAILED`.** Two versions of `adb` are probably taking turns to restart the server. `macaron doctor`
names the other one, which is often from a package manager, or part of another tool.

**Without a cable**, on Android 11 or newer: `macaron device pair` with the address and code that **Pair device with pairing code** shows.
That connects as well. If it could not find the phone, use `macaron device connect` with the address from the page **Wireless debugging**
itself, whose port is a different one.

**A phone comes back after `macaron device disconnect`.** ADB finds paired phones on the network and connects to them by itself. To prevent
that, turn off **Wireless debugging** on the phone, or forget this computer there, under **Paired devices**.

**`macaron screen mirror` needs scrcpy.** `brew install scrcpy` on macOS, `winget install --exact Genymobile.scrcpy` on Windows, and on
Linux as [its guide](https://github.com/Genymobile/scrcpy/blob/master/doc/linux.md) says. Taking screenshots and recording work without it.

**A recording is shorter than expected.** Android only records frames in which something changes.

## Emulators

See [Slow, or not starting](emulators.md#slow-or-not-starting).

## Building

**`BUILD_FAILED`.** The errors of the compiler are in the message, and the complete output of Gradle in the file it names. Macaron runs
the project's own `./gradlew`, so if that fails too, the problem is in the project.

**Wrong Java version.** Projects often need a particular one. `macaron java install 21 --use` adds it without changing the rest of your
computer.

**`VARIANT_AMBIGUOUS` or `MODULE_AMBIGUOUS`.** `macaron project info` lists what there is. `macaron config init` remembers your choice.

**A Capacitor app shows an old version.** Build and sync the web part first: `npm run build && npx cap sync android`.

## Installing

| Message | What it means |
| --- | --- |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | The installed app was signed with another key. Uninstall it first, which deletes its data |
| `INSTALL_FAILED_VERSION_DOWNGRADE` | The installed app has a higher `versionCode` |
| `INSTALL_FAILED_INSUFFICIENT_STORAGE` | The device is full. See `macaron device info` |
| `INSTALL_PARSE_FAILED_NO_CERTIFICATES` | The APK is not signed. Release builds usually are not: `macaron sign` |

## The app does not reach the development server

On the device, `localhost` is the device. `macaron network reverse 3000` makes its port 3000 lead to that of your computer. On an
emulator, `10.0.2.2` is your computer as well. Android blocks plain `http://` in release builds, unless the app allows it.

## The command line

**`macaron: command not found`.** The directory it is in has to be on your `PATH`. Open a new terminal after changing that.

**Tab does nothing.** Run `macaron completion install`, then open a new terminal.

**A password is asked for each time.** `macaron key remember` stores it in the credential store of your system. On Linux, that takes
`secret-tool` and a running keyring.

## The desktop application

**It does not find the SDK, but the terminal does.** Applications do not get the environment of your terminal. Macaron reads that of your
login shell on macOS and Linux. If yours sets `ANDROID_HOME` elsewhere, use `macaron config set sdk.path <directory>`, which applies
everywhere.

**macOS refuses to open it.** Builds without a Developer ID are not trusted after a download. Allow it under **System Settings ›
Privacy & Security**, or build it yourself.

**The window stays empty on Linux.** This is usually WebKitGTK and the graphics driver. Try
`WEBKIT_DISABLE_DMABUF_RENDERER=1 macaron-desktop`.

## Reporting a problem

[Open an issue](https://github.com/sugarcoat-sh/Macaron/issues) with the output of the command with `--verbose`, and of
`macaron doctor --json`. Look through both first: they contain paths, and names of your devices.
