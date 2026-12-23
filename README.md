# Macaron

Android development, made sweet.

Macaron is one command line tool, and one typed API, for the jobs that otherwise take `adb`, `emulator`, `avdmanager`,
`sdkmanager`, `aapt2` and a lot of flags. It uses the tools Google ships rather than replacing them, and does not need
Android Studio.

```bash
macaron setup                                   # installs what is missing: JDK, Android SDK, emulator
macaron emulator create pixel-9 --profile pixel_9
macaron run --emulator pixel-9                  # builds the app in this directory, installs and launches it
macaron logs --app com.example.app --follow     # keeps going when the app restarts
macaron test --connected                        # instrumented tests, with failures you can read
macaron network reverse 3000                    # the device reaches your development server
macaron screenshot home.png
macaron sign app-release-unsigned.apk --key release
```

Leave out an argument and Macaron asks. Add `--json` and it never does.

> **Status: early.** Setup, devices, emulators, Gradle builds, apps, files, ports, logs, screenshots, the user interface, signing and
> the MCP server and the desktop app work today. Publishing to Google Play has only been tested against a
> simulated server. See the [roadmap](docs/roadmap.md), which also lists
> [what has and has not been tested](docs/roadmap.md#what-has-been-tested).

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/sugarcoat-sh/Macaron/main/scripts/install.sh | sh     # macOS and Linux
npm install --global @sugarcoat.sh/macaron                                                         # with Node.js 24 or newer
```

The desktop app, and the command line tool for Windows, are on the [releases page](https://github.com/sugarcoat-sh/Macaron/releases/latest).
[Getting started](docs/getting-started.md) has the details, and leads from nothing to a running app.

Then run `macaron setup`. It uses the Android SDK and Java you already have, installs what is missing, and can be run again after
an interruption. `macaron setup --dry-run` shows what it would do. Downloads are checked against the checksums Google and
Adoptium publish. The Android SDK has its own [licence agreement](https://developer.android.com/studio/terms), which Macaron asks
you to accept and never accepts for you.

## Projects

`macaron run`, `build`, `test` and `clean` work in the directory of an Android project, or anywhere inside it. Macaron finds the
Android part of Capacitor, React Native, Flutter and Cordova projects too. It uses the project's own Gradle wrapper and does not
change the project. The web part of a project is yours to build and sync first, for example with
`npm run build && npx cap sync android`.

```bash
macaron project info                            # modules and variants
macaron build --release --format aab
macaron build --variant freeDebug -- --offline  # everything after -- goes to Gradle
macaron config init                             # remember the choices for the whole team
```

## Signing

```bash
macaron key create upload --purpose upload      # or: macaron key import release.jks
macaron build --release --format aab
macaron sign app/build/outputs/bundle/release/app-release.aab --key upload
```

Macaron keeps app signing, upload and debug keys apart, never overwrites a key or a signature unasked, and verifies what it signed.
Passwords come from a prompt, the environment, or the credential store of your operating system, and are never written to a file.
[docs/signing.md](docs/signing.md) explains which key you need, backups, and signing in CI.

## Publishing to Google Play

```bash
macaron publish app-release-signed.aab --notes "Faster start"             # to internal testers
macaron publish promote com.example.app --from internal --to production --rollout 10
macaron publish rollout com.example.app 50                                # or --halt
macaron publish status com.example.app
```

Each of these says what it is about to do and asks first. Production is never the default, and a rollout that is going on is never
replaced unasked. [docs/publishing.md](docs/publishing.md) explains the service account it needs.

## Tab completion

```bash
macaron completion install                      # zsh, bash and fish. "macaron setup" offers it as well
```

Tab then completes commands and options, and also the names of your devices, emulators, installed apps and keys. For PowerShell, add
`macaron completion script powershell | Out-String | Invoke-Expression` to your `$PROFILE`.

## Desktop application

The same in a window, with the screen of your device, live logs, a file browser, and drag and drop. It is built with Tauri and Vue, and
is not a browser in disguise. See [docs/desktop.md](docs/desktop.md).

```bash
npm run desktop:build                           # needs Rust, see docs/desktop.md
```

## Using the screen

```bash
macaron ui inspect                              # the texts, buttons and fields on the screen
macaron ui tap "Sign in"                        # waits for the button, then taps it
macaron ui tap --id email && macaron input text ada@example.com
macaron ui wait Welcome --timeout 30s
macaron screen record login.mp4                 # until Ctrl-C, or for --duration 20s
macaron screen mirror                           # in a window, with scrcpy if you have it
```

## For scripts and coding agents

`macaron mcp` is an MCP server, which gives agents typed tools to build your app, look at it and use it:

```bash
claude mcp add macaron -- macaron mcp           # for other agents, see docs/agents.md
```

Deleting things, shell access, licences, release keys and publishing need [your permission](docs/agents.md#what-the-agent-may-do).

On the command line:

- `--json` prints exactly one JSON document on stdout, also for errors. Streaming commands print one object per line.
- The exit code is 0 if and only if `success` is `true`. [Other codes](docs/cli.md#exit-codes) say what kind of failure it was.
- With several devices connected and none chosen, commands fail with `MULTIPLE_DEVICES` rather than guess.
- Destructive commands need `--yes`. `--dry-run` shows what any command would change.
- `macaron schema` describes every command: arguments, defaults, input and output schemas, and errors.

```console
$ macaron emulator start pixel-9 --wait --json
{"success":true,"device":{"id":"emulator-5554","name":"pixel-9","status":"ready","apiLevel":36, ...}}

$ macaron app list --json
{"success":false,"error":{"code":"MULTIPLE_DEVICES","message":"Multiple Android devices are connected.",
 "suggestion":"Specify a target using --device, or set a default with \"macaron device use\".",
 "details":{"devices":["emulator-5554","R5CT10ABCDE"]}}}
```

## API

```ts
import { Macaron } from '@sugarcoat.sh/macaron';

const macaron = new Macaron();
const device = await macaron.emulators.start('pixel-9', { wait: true });

await device.apps.install('./app-debug.apk');
await device.apps.launch('com.example.app');
await device.screen.capture('./home.png');
await device.files.push('./photo.jpg');
await device.network.reverse(3000);

for await (const entry of device.logs.stream({ app: 'com.example.app', level: 'error' })) {
  console.log(entry.message);
}
```

See [docs/api.md](docs/api.md).

## Documentation

- [Getting started](docs/getting-started.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Command reference](docs/cli.md)
- [API](docs/api.md)
- [Configuration](docs/configuration.md)
- [Emulators](docs/emulators.md)
- [Signing](docs/signing.md)
- [Publishing to Google Play](docs/publishing.md)
- [Coding agents and automation](docs/agents.md)
- [Continuous integration](docs/ci.md)
- [Desktop application](docs/desktop.md)
- [Architecture and decisions](docs/architecture.md)
- [Roadmap](docs/roadmap.md)
- [Contributing](CONTRIBUTING.md) and [releasing](docs/releasing.md)

## Privacy

Macaron has no accounts and no telemetry. It uploads only what you publish, and downloads only what you ask it to install, from Google (Android SDK), Eclipse
Adoptium (JDKs) and GitHub, where Adoptium's JDKs and Google's bundletool are published. Google's Android CLI, which it uses to
install SDK packages, reports usage by default. Macaron always turns that off with `--no-metrics`. Gradle, and tools you run
through `macaron raw`, behave as they normally do.

## License

[MIT](LICENSE)
