# Architecture

```text
packages/desktop                            Tauri and Vue, talks to `macaron rpc`
      │
packages/cli   @sugarcoat.sh/macaron        definitions of commands, prompts, output, MCP and RPC servers
      │
packages/core  @sugarcoat.sh/macaron-core   everything Macaron knows about Android
      │
adb, emulator, avdmanager, Android CLI, aapt2, Gradle, bundletool, apksigner, jarsigner, keytool
```

**Core** knows nothing about terminals, arguments or prompts. `Macaron` wires it together:

- `process.ts` is the only place that starts subprocesses. Arguments are arrays and never pass through a shell.
- `sdk.ts`, `java.ts` and `config.ts` find things.
- `adb.ts` runs `adb`, parses its output and translates its errors.
- `device.ts` is a device, with `apps`, `files`, `network`, `logs`, `screen` and `input` on it.
- `readiness.ts` decides when Android is usable, for emulators and devices alike.
- `recording.ts` records the screen with Android's own recorder, and `scrcpy.ts` starts scrcpy, if it is installed, to mirror it.
- `ui.ts` reads what is on the screen and finds elements in it.
- `emulators.ts` manages virtual devices and the life of the emulator process.
- `project.ts` finds projects, `gradle.ts` builds and tests them, and `gradle-output.ts` makes sense of what Gradle prints.
- `play.ts` publishes to Google Play, and `artifacts.ts` tells which app a file is.
- `keys.ts` keeps signing keys, `credentials.ts` their passwords, and `signing.ts` signs and verifies.
- `run.ts` and `setup.ts` combine the others into one step.
- `download.ts`, `zip.ts` and `lock.ts` fetch, verify and unpack things, one process at a time.
- `models.ts` holds the data models as Zod schemas.

**CLI** commands are plain objects (`define.ts`) with an input schema, an output schema, prompts, examples and a `run` function.
`program.ts` turns them into a Commander program. `macaron schema`, `--help` and `docs/cli.md` are generated from the same
objects, and tests check that every example parses. So is what the Tab key offers: the shell scripts in `shells.ts` ask
`completion.ts` each time, which runs the prompt of a parameter to learn the choices it would give. They never go out of date.

## Decisions

**Two packages, not eleven.** The specification proposes separate packages for adb, sdk, emulator, types and so on, and also
asks not to create boundaries without a purpose. Those parts are always used together and share internals, so they are modules
of core. The desktop app is a package, since it is a separate product.

**The MCP server is part of the CLI.** The commands already have schemas, descriptions and a flag for what is destructive, and an agent
should get the same behaviour as a person. So `mcp.ts` offers a selection of them as tools instead of defining its own. It needs no
package, as it would depend on all of the CLI, and is loaded only by `macaron mcp`. The official MCP SDK handles the
protocol, in its 2026 version as well as the older ones.

**The desktop app talks to one process.** `macaron rpc --stdio` stays running and speaks JSON-RPC 2.0, one message per line. Its
methods are the commands again, listed in `methods.ts`, so the app has the validation, the prompts and the errors of the CLI, and TypeScript
knows the parameters and the result of each. `protocol.ts` describes the messages. Commands that run arbitrary programs are not among the
methods. Those that destroy something fail unless the call says that the user has confirmed, and describe what they would do.
`rpc-client.ts` is the other end, for browsers and Node.js alike.

**Permissions belong to the person, not to the agent.** They are set where the server is started. An option such as `confirm: true` on a
tool would only make the agent say yes to itself. Tools without permission are left out rather than failing, which also keeps the
agent from trying.

**The npm scope is `@sugarcoat.sh`.** The specification suggests `@sugarcoat`, but Butter is already published under
`@sugarcoat.sh`.

**Google's Android CLI is an adapter, not a dependency.** During 2026 Google deprecated `sdkmanager`, `avdmanager` and direct use
of `emulator` in favour of a new `android` command. In command-line tools 24, `sdkmanager` already forwards to it.
Macaron uses `android` to install packages when it is present, and `sdkmanager` otherwise. It keeps calling `emulator` and
`avdmanager`, because `android emulator` (24.0) cannot choose the port, name, system image, acceleration or boot timeout. The port
is what lets Macaron know which emulator is which. Expect these to be the next adapters to change.

**Macaron asks for licence consent itself.** The new `sdkmanager` no longer does: installing counts as agreeing. So
`sdk install` refuses without `--accept-licenses` or a confirmed prompt, and `--yes` is deliberately not enough. The `sdk licenses`
command from the specification was left out, as the tool behind it has become a no-op.

**Gradle describes the project itself.** Build files are programs, so reading them as text only goes so far. Macaron passes
Gradle an init script that asks the Android Gradle Plugin for modules and variants. It lives in Macaron's own directory, so the
project stays untouched, and it works with the configuration cache. APKs are found through the `output-metadata.json` the
plugin writes, not by guessing file names.

**Downloads are verified, and continue where they stopped.** Google publishes SHA-1 checksums for the command-line tools, and
Adoptium SHA-256 for JDKs. bundletool is pinned to one version whose SHA-256 is in the source. SDK packages are
downloaded and verified by Google's own tool.

**bundletool needs a debug key that exists.** Installing an `.aab` means signing the APKs made from it. Macaron uses the debug key
that Android builds create, and if there
is none, fails with the command that creates it.

**Passwords stay out of sight.** `keytool` and `jarsigner` read them from variables that exist only in the child process, and
`apksigner` from standard input. The credential stores get them through standard input as well. None ever is an argument, which
every program on the computer could read. macOS and Windows are reached through `security` and PowerShell rather than a
native module, which would complicate installing and the standalone build.

**`key export` is not a backup.** It writes the public certificate, which is what Google Play means by exporting an upload key. Copying
the private key is a separate command, `key backup`, so that nobody does it by accident.

**The exit code of `jarsigner -verify` is not trusted.** It is 0 for a bundle without a signature, and for one that had files added
after signing. Macaron reads the output instead. Likewise, signing a signed bundle again would add a second signature, so
`--replace-signature` removes the first.

**Alignment is always for 16 KB pages.** Newer devices need it and older ones do not mind. It takes build tools 35 or newer.

**An emulator is identified by asking it.** Macaron picks a free port, then checks that the emulator answering there reports the
expected name. Names map to ADB serials through the emulator console, which works before Android has booted.

**Ready means the package manager answers.** Being listed by ADB is not enough, nor is `sys.boot_completed`, which can be set
slightly earlier.

**Cancelling a start stops the emulator, timing out does not.** Someone who presses Ctrl-C does not want it. Someone whose boot
timed out may want to wait longer.

**App logs are matched by user id.** Process ids change when an app restarts. The user id does not, so following an app needs no
bookkeeping. Apps that share a user id are shown together.

**Success and exit code always agree.** `macaron doctor` therefore exits with 0 even when it finds problems. `doctor --strict` turns
them into an error, for CI.

**Elements are found by what they say.** `ui tap "Sign in"` survives another screen size, where coordinates do not. It relies on
`uiautomator`, which is part of Android and needs nothing installed on the device, but takes about a second and waits for the
screen to be still. If that turns out too slow, a helper app on the device would be the alternative.

**App labels are not listed.** Android has no command that returns them, and reading them would mean downloading every APK.
`app install` shows the label, as it has the APK at hand.

**Standalone executables use Node.js SEA for now.** Measured on Linux x64 with Node.js 24.24.0 and Bun 1.5.0, as medians of 15 runs:

| | Size | Compressed | `--version` | `emulator list` | Peak memory |
| --- | --- | --- | --- | --- | --- |
| npm package | | | 104 ms | 116 ms | |
| Node.js SEA | 110 MB | 41 MB | 55 ms | 69 ms | 84 MB |
| Bun compile | 165 MB | 82 MB | 20 ms | 28 ms | 46 MB |

All integration tests pass with each of them. SEA is half the download and runs on the same runtime as the npm package. Bun starts
faster, uses less memory and can build for other platforms. The choice should be made again when the desktop app needs its sidecar,
where memory matters more. No code depends on it.
