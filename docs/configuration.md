# Configuration

Macaron works without any. To see what is in effect, and where each value comes from, run `macaron config inspect`.

Values are taken from the first of these that has one:

1. Command line options
2. Environment variables
3. The project file, `macaron.config.json`, in the current directory or the nearest one above it
4. The user file, which `macaron config set` writes to
5. Automatic detection

| Key | Environment | Meaning |
| --- | --- | --- |
| `sdk.path` | `ANDROID_HOME`, `ANDROID_SDK_ROOT` | Android SDK directory |
| `java.home` | `JAVA_HOME` | JDK that runs Android tools |
| `device` | `MACARON_DEVICE`, `ANDROID_SERIAL` | Default device |
| `emulator.default` | `MACARON_EMULATOR` | Emulator that `macaron emulator start` starts |
| `emulator.profile` | | Device profile for new emulators, such as `pixel_9` |
| `emulator.apiLevel` | | Android version for new emulators, such as `36` |
| `project.directory` | | Project to build when not inside one |
| `project.module` | | Gradle module of the app, such as `:app` |
| `build.variant` | | Variant to build when neither `--variant`, `--release` nor `--debug` is given |
| `signing.key` | `MACARON_KEY` | Name of the key that `macaron sign` uses |
| `play.credentials` | `MACARON_PLAY_CREDENTIALS`, `GOOGLE_APPLICATION_CREDENTIALS` | Key file of the service account that [publishes to Google Play](publishing.md). Keep it out of the project |
| `updates.check` | `MACARON_UPDATES_CHECK` | `false` stops looking for [new versions of Macaron](getting-started.md#updating) once a day |
| `aliases.<name>` | | Device alias, usually set with `macaron device alias` |

```json
{
  "$schema": "https://raw.githubusercontent.com/sugarcoat-sh/Macaron/main/schemas/macaron.config.schema.json",
  "project": { "directory": "apps/mobile" },
  "build": { "variant": "freeDebug" },
  "emulator": { "default": "pixel-9" },
  "aliases": { "ci": "avd:pixel-9" }
}
```

`macaron config init` creates this file for a project. It belongs in version control.

- Relative paths are relative to the file they are in.
- Unknown keys are ignored, and listed by `macaron config inspect` and `macaron doctor`.
- Configuration never holds secrets. `macaron device pair` reads its code from a prompt or `MACARON_PAIRING_CODE`. For
  passwords of signing keys, see [Signing](signing.md#where-keys-and-passwords-are).

The user file is in `~/.config/macaron` on Linux, `~/Library/Application Support/Macaron` on macOS and `%APPDATA%\Macaron` on
Windows. `MACARON_CONFIG_DIR` moves it.

## How the SDK is found

After the steps above: `sdk.dir` in the `local.properties` of a Gradle project, the standard locations of Android Studio,
Homebrew and Debian, and finally the SDK that an `adb` on `PATH` belongs to.

An SDK path set by an option or a configuration file must exist. A stale `ANDROID_HOME` is skipped, and reported by
`macaron doctor`.

## How the project is found

`--project`, then `project.directory`, then the project around the current directory, then projects up to three levels below. Of
several, Macaron asks which one, or fails with `PROJECT_AMBIGUOUS`.

## What Macaron stores

| What | Linux | macOS | Windows |
| --- | --- | --- | --- |
| Configuration, and signing keys in `keys` | `~/.config/macaron` | `~/Library/Application Support/Macaron` | `%APPDATA%\Macaron` |
| JDKs and bundletool | `~/.local/share/macaron` | `~/Library/Application Support/Macaron/data` | `%LOCALAPPDATA%\Macaron\data` |
| Unfinished downloads | `~/.cache/macaron` | `~/Library/Caches/Macaron` | `%LOCALAPPDATA%\Macaron\cache` |
| Logs of emulators and builds | `~/.local/state/macaron` | `~/Library/Logs/Macaron` | `%LOCALAPPDATA%\Macaron` |

The logs of the last 20 builds are kept. All but the configuration can be deleted at any time. Before deleting that, make a
backup of your keys with `macaron key backup`.
