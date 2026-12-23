# Contributing

Node.js 24 or newer is required.

```bash
npm install
npm run check        # lint, types, unit and integration tests
npm run format       # fix formatting
npm run docs         # regenerate docs/cli.md and the configuration schema after changing a command
npm run macaron -- doctor
```

## Tests

- `packages/*/test/unit` tests parsers and logic. Parsers are tested with output captured from real tools, in
  `packages/core/test/fixtures`. If a new tool version prints something else, add its output there.
- `packages/cli/test/integration` runs the built CLI against `fake-tools.mjs`, which plays `adb`, the emulator,
  Google's Android CLI and a Gradle wrapper, and can fail in many ways. Set `MACARON_BIN` to test a standalone executable instead. Skipped on Windows.
- `packages/core/test/integration` sets up an SDK and a JDK from simulated servers.
- `npm run test:signing` builds and signs a real release, with the Android SDK and JDK of this computer. It needs no device.
- `npm run test:e2e -- <emulator>` uses real tools, a real emulator and the real Gradle project in `e2e/gradle-app`. Run it after touching anything that talks to a device. Without
  hardware acceleration, add `--acceleration off --timeout 15m`.

## Adding a command

Add a `defineCommand` to a file in `packages/cli/src/commands` and list it in `index.ts` there. Anything that would be useful without
a terminal belongs in core. Commands that change something need a `plan`, which must not change anything itself.
