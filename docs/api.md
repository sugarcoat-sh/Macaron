# API

Install `@sugarcoat.sh/macaron` and create a `Macaron`. Nothing is looked up or started until needed.

```ts
import { Macaron, MacaronError } from '@sugarcoat.sh/macaron';

const macaron = new Macaron({
  // All optional. Each takes precedence over the environment and configuration files.
  sdkPath: '/opt/android-sdk',
  javaHome: '/usr/lib/jvm/java-21-openjdk',
  device: 'pixel-9',
});
```

| Object | What it does |
| --- | --- |
| `macaron.devices` | `list`, `get`, `select`, `use`, `alias`, `connect`, `disconnect`, `pair`, `watch` |
| `macaron.emulators` | `list`, `get`, `profiles`, `systemImages`, `create`, `configure`, `clone`, `reset`, `start`, `stop`, `restart`, `delete`, `snapshots`, `saveSnapshot`, `loadSnapshot`, `deleteSnapshot` |
| `macaron.sdk` | `path`, `info`, `packages`, `available`, `updates`, `install`, `update`, `uninstall`, `findTool` |
| `macaron.java` | `list`, `current`, `inspect`, `install` |
| `macaron.keys` | `list`, `get`, `create`, `createDebug`, `import`, `exportCertificate`, `backup`, `delete`, `remember`, `forget`, `unlock` |
| `macaron.signing` | `sign`, `info`, `verify` |
| `macaron.play` | `status`, `publish`, `promote`, `rollout` |
| `macaron.artifacts` | `read`: which app an APK or App Bundle is |
| `macaron.config` | `get`, `inspect`, `set` |
| `macaron.project()` | Finds a project, with `info`, `build`, `builds`, `lastBuild`, `test` and `clean` |
| `macaron.run()` | Builds an app, installs and launches it |
| `macaron.setup()`, `planSetup()` | Installs what is missing, or lists it |
| `macaron.doctor()` | Checks the environment |

## Devices

`devices.get(reference)` accepts an alias, id, emulator name or model. `devices.select()` applies the same rules as the
command line: the configured default, else the only device connected, else a `MULTIPLE_DEVICES` error.

```ts
const device = await macaron.devices.get('pixel-9');

device.status; // 'ready', 'booting', 'offline', 'unauthorized', ...
await device.waitUntilReady({ timeout: 120_000 });
await device.info(); // battery, storage, screen

await device.apps.install(['base.apk', 'split_config.en.apk'], { grantPermissions: true });
await device.apps.launch('com.example.app');
await device.apps.info('com.example.app');

const { entries } = await device.logs.list({ app: 'com.example.app', since: 60_000, limit: 100 });
const { data, width, height } = await device.screen.screenshot(); // PNG as a Buffer
await device.screen.record('login.mp4', { duration: 20_000 }); // or pass an AbortSignal as `until`
for await (const event of device.screen.stream({ signal })) {} // live H.264 video, one picture at a time

await device.input.tap(540, 1200);
const finger = await device.input.touchscreen(); // for gestures of any shape, from Android 12
await finger.send('down', 540, 1200); // then 'move', and 'up' or 'cancel'
await finger.close(); // lifts it if it is still down
await device.input.text('hello world');
await device.input.key('enter');

const { elements } = await device.ui.inspect(); // texts, buttons and fields, with their positions
await device.ui.tap({ text: 'Sign in' }); // waits until it is there and enabled
await device.ui.waitFor({ id: 'welcome' }, { timeout: 30_000 });

await device.files.push('./photo.jpg', '/sdcard/Pictures/');
await device.files.list('/sdcard/Pictures');
await device.network.reverse(3000, 3000); // localhost:3000 on the device is port 3000 of this computer

await device.shell(['ls', '/sdcard/My Files']); // every argument is quoted
await device.shell('ls /sdcard | wc -l'); // shell syntax
```

A device object remembers its status from when it was created. `device.refresh()` updates it. Operations that need a booted
device check for themselves.

## Projects

```ts
const project = await macaron.project('./my-app'); // without a path, looks around the working directory

const { modules } = await project.info();
const { artifacts } = await project.build({ buildType: 'release', format: 'aab' });
await project.test({ variant: 'freeDebug', device: device.id }); // without a device, unit tests

const { device: used, launch } = await macaron.run({ project, emulator: 'pixel-9' });
```

A failed build throws `BUILD_FAILED`, whose `details` hold the `problems` with file and line, and the path of the complete log.
`TESTS_FAILED` holds each failed test with its stack trace.

## Signing

```ts
await macaron.keys.create('release', {
  purpose: 'app-signing',
  owner: { commonName: 'Ada Lovelace' },
  askPasswords: async ({ what }) => ({ keystore: await askSomehow(what) }),
});
const { signature } = await macaron.signing.sign('app-release-unsigned.apk', { key: 'release' });
```

Passwords come from `passwords`, the environment, the credential store, or `askPasswords`, in that order. See
[Signing](signing.md).

## Google Play

```ts
await macaron.play.publish('app-release-signed.aab', { notes: { 'en-US': 'Faster start' } }); // to internal testers
await macaron.play.promote('com.example.app', { from: 'internal', to: 'production', rollout: 10 });
await macaron.play.rollout('com.example.app', { rollout: 50 });
```

These take effect without asking, so ask first. They throw `ROLLOUT_ACTIVE` rather than ending a rollout or draft, unless `replace` is
`true`. See [Publishing](publishing.md) for the service account.

## Setup

Installing SDK packages needs `acceptLicenses: true`. Pass it only when the user has agreed to the
[Android SDK licence agreement](https://developer.android.com/studio/terms).

```ts
const { steps } = await macaron.planSetup();
if (steps.some((step) => step.status === 'missing')) await macaron.setup({ acceptLicenses: userAgreed });
```

## Events

```ts
for await (const { type, device } of macaron.devices.watch()) {
  console.log(type, device.name, device.status); // connected, changed or disconnected
}
```

Leaving the loop stops the underlying process, here and for `logs.stream()`.

## Cancellation, timeouts and progress

Every operation takes a `signal`, and long ones an `onProgress` callback:

```ts
const controller = new AbortController();

await macaron.emulators.start('pixel-9', {
  wait: true,
  timeout: 10 * 60_000,
  signal: controller.signal,
  onProgress: ({ stage, message }) => console.log(stage, message),
});
```

Emulators are meant to outlive the program that starts them. Aborting `start` stops the emulator again if that call started
it. Reaching `timeout` leaves it running, as it may only need longer, and says so in the error.

## Errors

Everything thrown on purpose is a `MacaronError` with a stable `code`, a `message` for people, and usually a `suggestion`
and structured `details`. All codes are in the [command reference](cli.md#error-codes).

```ts
try {
  await device.apps.install('app.apk');
} catch (error) {
  if (error instanceof MacaronError && error.code === 'APP_INSTALL_FAILED') {
    console.error(error.details?.reason); // such as INSTALL_FAILED_VERSION_DOWNGRADE
  }
}
```

## Schemas

Each model is also exported as a [Zod](https://zod.dev) schema: `deviceSchema`, `emulatorSchema`, `logEntrySchema` and so on.
