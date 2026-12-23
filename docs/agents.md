# Coding agents and automation

An agent that changes an Android app needs to build it, see it and use it. There are two ways to give it that:

- **The MCP server**, `macaron mcp`. The agent gets typed tools, screenshots as images, and only the permissions you give it.
- **The command line** with `--json`. This suits agents that have a terminal, scripts and CI.

Both run the same code.

## Setting up the MCP server

The agent starts the server itself, and talks to it through stdin and stdout. There is no network port and nothing keeps running
afterwards, except for emulators, which are meant to.

Claude Code, in the directory of your project:

```bash
claude mcp add macaron -- macaron mcp
```

Codex:

```bash
codex mcp add macaron -- macaron mcp
```

VS Code, in `.vscode/mcp.json`:

```json
{ "servers": { "macaron": { "type": "stdio", "command": "macaron", "args": ["mcp"] } } }
```

Cursor, in `.cursor/mcp.json`, and most others in a file of their own:

```json
{ "mcpServers": { "macaron": { "command": "macaron", "args": ["mcp"] } } }
```

If the agent cannot find `macaron`, use its full path: apps started from a dock or menu do not always see the `PATH` of your
terminal. The server works on the project in the directory it is started in.

### What the agent may do

By default: build and test the project, start and stop emulators, install, launch and stop apps, grant permissions to apps, tap and
type, take screenshots, read logs, copy files, and sign with the debug key. The rest needs your permission, which you give by adding
words after `--allow`:

| Word | Lets the agent |
| --- | --- |
| `destructive` | Uninstall apps, clear their data, delete files on the device, reset and delete emulators, remove SDK packages |
| `shell` | Run any command on the device |
| `licenses` | Install SDK packages. You accept the [Android SDK licence agreement](https://developer.android.com/studio/terms) by adding this |
| `signing` | Sign with your release and upload keys. It never sees the keys or their passwords, so store the password first with `macaron key remember` |
| `publishing` | Release your apps to users on Google Play, and change releases that are out. Only useful with a [service account](publishing.md) |

```bash
claude mcp add macaron -- macaron mcp --allow destructive shell
```

Tools that are not allowed do not exist for the agent. It cannot allow them itself, other than by changing its own configuration, so
do not let it do that unasked. Creating, importing, copying and deleting signing keys, and changing the configuration of
Macaron, are not available to agents at all.

What the server writes on this computer stays inside the directory it was started in. Keep in mind that a build runs the
code of the project, as it does when you start it yourself.

`macaron mcp --device pixel-9` makes the agent use one device, unless it names another.

### Tools

The tools are commands of the [command line](cli.md) with `_` for spaces: `app_launch` is `macaron app launch`. Fields and results are
those of `--json`.

| For | Tools |
| --- | --- |
| The project | `project_info`, `build`, `run`, `test` |
| Devices and emulators | `device_list`, `device_info`, `emulator_list`, `emulator_create`, `emulator_start`, `emulator_stop`, `emulator_reset`*, `emulator_delete`*, `device_shell`* |
| The screen | `ui_inspect`, `ui_tap`, `ui_wait`, `screen_capture`, `input_tap`, `input_swipe`, `input_text`, `input_key` |
| Apps | `app_list`, `app_info`, `app_install`, `app_launch`, `app_stop`, `app_grant`, `app_revoke`, `app_clear`*, `app_uninstall`*, `logs` |
| Files and ports | `file_list`, `file_push`, `file_pull`, `file_delete`*, `network_reverse` |
| The Android SDK | `doctor`, `sdk_info`, `sdk_list`, `sdk_search`, `sdk_install`*, `sdk_uninstall`* |
| Signing | `key_list`, `sign`, `sign_info` |
| Google Play | `publish`*, `publish_status`*, `publish_promote`*, `publish_rollout`* |

\* Needs a permission.

## A loop that works

1. `project_info` to find modules and variants.
2. `run` to build the app, install it and launch it. It starts an emulator if no device is connected.
3. `ui_inspect` for the texts, buttons and fields on the screen, or `screen_capture` to judge how it looks.
4. `ui_tap` with the text of a button. For a field, `ui_tap` and then `input_text`.
5. `ui_wait` for something on the next screen. This is quicker and more reliable than a fixed pause.
6. `logs` with the app and the level `error`.
7. Change the code, and go back to 2.

Give elements a text, a content description or a test tag if an agent has trouble finding them. It helps people who use a screen
reader as well.

## The same with the command line

```bash
macaron run --variant freeDebug --json
macaron ui tap "Sign in" --json
macaron ui wait Welcome --timeout 30s --json
macaron logs --app com.example.app --level error --since 1m --json
macaron test --connected --json
```

- Exactly one JSON document is printed on stdout, also for errors. It always has `success`.
- The exit code is 0 if and only if `success` is `true`.
- Nothing is ever asked with `--json`. A missing value is an error that says how to pass it.
- An error has a stable `code`, a `message`, and mostly a `suggestion`.
- `--dry-run --json` returns the plan of a command that changes something.
- `macaron schema <command>` describes the input, output and errors of a command as JSON Schema.

Streams print one JSON object per line, and end with one of type `end` or `error`:

```console
$ macaron logs --app com.example.app --follow --timeout 30s --json
{"type":"log","entry":{"timestamp":"2026-12-23T06:03:56.760Z","level":"error","tag":"Checkout","message":"..."}}
{"type":"end","success":true}
```

`macaron device watch --json` streams devices as they connect, change and disconnect in the same way.

### In CI

A user interface test on GitHub Actions, on a Linux runner that has KVM enabled:

```bash
macaron emulator create ci --api 35
macaron emulator start ci --wait --headless --timeout 10m
macaron run --variant debug
macaron ui wait Welcome --timeout 1m
macaron screenshot welcome.png
```

The workflow of [this repository](../.github/workflows/ci.yml) shows the steps before that, such as access to KVM.
