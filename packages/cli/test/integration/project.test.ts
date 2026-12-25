import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { FakeSdk, phone } from './fake-sdk.ts';

const failure = (code: string) => ({ success: false, error: expect.objectContaining({ code }) });
const captured = (name: string) =>
  readFileSync(join(import.meta.dirname, '../../../core/test/fixtures', name), 'utf8');

afterAll(() => FakeSdk.cleanUp());

/** The fake tools are shell scripts. */
const suite = describe.skipIf(process.platform === 'win32').concurrent;

const PACKAGE = 'com.example.shop';

const variant = (name: string, buildType: string, flavors: string[] = []) => ({
  name,
  buildType,
  flavors,
  applicationId: PACKAGE,
});
const model = (...variants: ReturnType<typeof variant>[]) =>
  JSON.stringify([
    {
      path: ':app',
      directory: '$ROOT/app',
      type: 'application',
      pluginVersion: 'Android Gradle Plugin version 9.5.3',
      buildDirectory: '$ROOT/app/build',
      variants,
    },
  ]);
const metadata = (name: string, ...files: [file: string, abi?: string][]) =>
  JSON.stringify({
    applicationId: PACKAGE,
    variantName: name,
    elements: files.map(([outputFile, abi]) => ({
      outputFile,
      versionCode: 3,
      versionName: '1.2',
      filters: abi ? [{ filterType: 'ABI', value: abi }] : [],
    })),
  });

const SIMPLE = {
  'model.json': model(variant('debug', 'debug'), variant('release', 'release')),
  'assembleDebug/outputs/apk/debug/app-debug.apk': 'apk',
  'assembleDebug/outputs/apk/debug/output-metadata.json': metadata('debug', ['app-debug.apk']),
  'bundleRelease/outputs/bundle/release/app-release.aab': 'bundle',
};

suite('projects', () => {
  it('describes a project found from a subdirectory', async () => {
    const sdk = new FakeSdk();
    const root = sdk.project('shop', SIMPLE);
    sdk.files({ 'shop/app/src/main/x': '' });
    sdk.cwd = join(root, 'app/src/main');
    const { json } = await sdk.run(['project', 'info', '--json']);
    expect(json).toMatchObject({
      success: true,
      project: {
        kind: 'native',
        root,
        gradleVersion: '9.9.4',
        modules: [
          { path: ':app', pluginVersion: '9.5.3', variants: [{ name: 'debug' }, { name: 'release' }] },
        ],
      },
    });
  });

  it('builds an APK or a bundle, and keeps the log', async () => {
    const sdk = new FakeSdk();
    const root = sdk.project('shop', SIMPLE);
    const apk = await sdk.run(['build', '--json', '--', '--offline', '-Pkey=a b']);
    expect(apk.json).toMatchObject({
      success: true,
      build: {
        module: ':app',
        variant: 'debug',
        applicationId: PACKAGE,
        artifacts: [
          {
            path: join(root, 'app/build/outputs/apk/debug/app-debug.apk'),
            format: 'apk',
            versionName: '1.2',
            versionCode: 3,
            bytes: 3,
          },
        ],
      },
    });
    const { logFile } = apk.json.build as unknown as { logFile: string };
    expect(readFileSync(logFile, 'utf8')).toContain('BUILD SUCCESSFUL');
    const bundle = await sdk.run(['build', '--release', '--format', 'aab', '--json']);
    expect(bundle.json).toMatchObject({
      build: { variant: 'release', artifacts: [{ path: expect.stringMatching(/app-release\.aab$/) }] },
    });
    const calls = sdk.gradleCalls();
    expect(calls.map((call) => call.task)).toEqual([
      ':macaronModel',
      ':app:assembleDebug',
      ':macaronModel',
      ':app:bundleRelease',
    ]);
    // Gradle has to use the same Java as Macaron, and gets extra options as they are.
    expect(calls[1]).toMatchObject({
      java: join(sdk.home, 'jdk'),
      args: ['--console=plain', ':app:assembleDebug', '--offline', '-Pkey=a b'],
    });
    expect(readdirSync(root).sort()).toEqual(['app', 'gradle', 'gradle-fake', 'gradlew', 'settings.gradle']);
  });

  it('lists the variants when it is not clear which one is meant', async () => {
    const sdk = new FakeSdk();
    sdk.project('shop', {
      'model.json': model(
        variant('freeDebug', 'debug', ['free']),
        variant('paidDebug', 'debug', ['paid']),
        variant('freeRelease', 'release', ['free']),
      ),
      'assemblePaidDebug/outputs/apk/paid/debug/shop.apk': 'apk',
      'assemblePaidDebug/outputs/apk/paid/debug/output-metadata.json': metadata('paidDebug', ['shop.apk']),
    });
    const { json } = await sdk.run(['build', '--json']);
    expect(json).toMatchObject({
      error: { code: 'VARIANT_AMBIGUOUS', details: { variants: ['freeDebug', 'paidDebug'] } },
    });
    expect((await sdk.run(['build', '--variant', 'nope', '--json'])).json).toEqual(
      failure('VARIANT_NOT_FOUND'),
    );
    expect((await sdk.run(['build', '--module', 'web', '--json'])).json).toEqual(failure('MODULE_NOT_FOUND'));

    // Once chosen for the project, it need not be repeated.
    const init = await sdk.run(['config', 'init', '--variant', 'paidDebug', '--json']);
    expect(init.json).toMatchObject({
      file: join(sdk.home, 'macaron.config.json'),
      values: { 'project.directory': 'shop', 'build.variant': 'paidDebug' },
    });
    expect((await sdk.run(['build', '--json'])).json).toMatchObject({ build: { variant: 'paidDebug' } });
    expect((await sdk.run(['config', 'init', '--variant', 'paidDebug', '--json'])).json).toEqual(
      failure('FILE_EXISTS'),
    );
  });

  it('points at the mistake when a build fails', async () => {
    const sdk = new FakeSdk();
    sdk.project('shop', { ...SIMPLE, 'assembleDebug.txt': captured('gradle-java-error.txt') });
    const { json, exitCode } = await sdk.run(['build', '--json']);
    expect(exitCode).toBe(1);
    expect(json).toMatchObject({
      error: {
        code: 'BUILD_FAILED',
        details: {
          problems: [{ line: 16, message: 'cannot find symbol: variable vew' }],
          logFile: expect.any(String),
        },
      },
    });
  });

  it('counts passed and failed tests', async () => {
    const sdk = new FakeSdk({ devices: [phone()] });
    const root = sdk.project('shop', {
      ...SIMPLE,
      'testDebugUnitTest/test-results/testDebugUnitTest/TEST-a.xml': captured('junit-failed.xml'),
      'testDebugUnitTest.txt': '* What went wrong:\nThere were failing tests.\n',
      'connectedDebugAndroidTest/outputs/androidTest-results/connected/debug/TEST-b.xml':
        captured('junit-connected.xml'),
    });
    expect((await sdk.run(['test', '--json'])).json).toMatchObject({
      error: {
        code: 'TESTS_FAILED',
        details: { total: 1, failed: 1, failures: [{ name: 'greetsByName' }] },
      },
    });
    const connected = await sdk.run(['test', '--connected', '--json']);
    expect(connected.json).toMatchObject({
      success: true,
      tests: { total: 1, passed: 1, failed: 0, device: 'PHONE1' },
    });
    expect(sdk.gradleCalls().at(-1)?.serial).toBe('PHONE1');
    // Without this, the app and its data would be gone afterwards.
    expect(sdk.gradleCalls().at(-1)?.args.join(' ')).toContain('leaveApksInstalledAfterRun=true');
    expect((await sdk.run(['clean', '--project', root, '--json'])).json).toMatchObject({ success: true });
    expect(sdk.gradleCalls().at(-1)?.task).toBe('clean');
  });

  it('builds, installs the APK that fits the device and launches it', async () => {
    const sdk = new FakeSdk({
      devices: [
        phone({
          abis: 'arm64-v8a,armeabi-v7a',
          packages: { [PACKAGE]: { uid: 10140 } },
        }),
      ],
    });
    sdk.project('shop', {
      ...SIMPLE,
      'assembleDebug/outputs/apk/debug/x86.apk': 'x86',
      'assembleDebug/outputs/apk/debug/arm.apk': 'arm',
      'assembleDebug/outputs/apk/debug/output-metadata.json': metadata(
        'debug',
        ['x86.apk', 'x86_64'],
        ['arm.apk', 'arm64-v8a'],
      ),
    });
    const { json, stderr } = await sdk.run(['run', '--json']);
    expect(json, stderr).toMatchObject({
      success: true,
      device: { id: 'PHONE1' },
      build: { variant: 'debug' },
      launch: { package: PACKAGE },
    });
    expect(
      sdk
        .calls('adb')
        .find((args) => args.includes('install'))
        ?.at(-1),
    ).toMatch(/arm\.apk$/);
  });

  it('offers the last builds without asking Gradle', async () => {
    const sdk = new FakeSdk({ devices: [phone({ packages: { [PACKAGE]: { uid: 10130 } } })] });
    const root = sdk.project('shop', SIMPLE);
    const none = await sdk.run(['run', '--last', '--json']);
    expect(none.json).toEqual(failure('ARTIFACT_NOT_FOUND'));
    await sdk.run(['build', '--json']);
    await sdk.run(['build', '--release', '--format', 'aab', '--json']);
    const asked = sdk.gradleCalls().length;

    const { json } = await sdk.run(['project', 'builds', '--json']);
    const apk = join(root, 'app/build/outputs/apk/debug/app-debug.apk');
    expect(json).toMatchObject({
      builds: [
        { variant: 'release', format: 'aab' },
        { variant: 'debug', format: 'apk', applicationId: PACKAGE, artifacts: [{ path: apk, bytes: 3 }] },
      ],
    });
    const ran = await sdk.run(['run', '--last', '--json']);
    expect(ran.json).toMatchObject({ build: { variant: 'debug' }, launch: { package: PACKAGE } });
    expect(sdk.calls('adb').some((call) => call.includes(apk))).toBe(true);
    expect((await sdk.run(['run', '--last', '--release', '--json'])).json).toEqual(
      failure('ARTIFACT_NOT_FOUND'),
    );
    expect(sdk.gradleCalls()).toHaveLength(asked);

    // What was deleted is not offered.
    rmSync(join(root, 'app/build/outputs/apk'), { recursive: true });
    const left = await sdk.run(['project', 'builds', '--json']);
    expect(left.json).toMatchObject({ builds: [{ variant: 'release' }] });
  });

  it('says how to get a device before building anything', async () => {
    const sdk = new FakeSdk();
    sdk.project('shop', SIMPLE);
    expect((await sdk.run(['run', '--json'])).json).toEqual(failure('NO_DEVICES'));
    expect(sdk.gradleCalls().map((call) => call.task)).toEqual([':macaronModel']);
  });

  it('stops Gradle when cancelled', async () => {
    const sdk = new FakeSdk();
    sdk.project('shop', SIMPLE);
    const { child, done } = sdk.spawn(['build', '--json', '--', '-Pslow']);
    const pidFile = join(sdk.sdk, 'gradle.pid');
    while (!existsSync(pidFile) || readFileSync(pidFile, 'utf8') === '')
      await new Promise((next) => setTimeout(next, 20));
    child.kill('SIGINT');
    const { json, exitCode } = await done;
    expect(exitCode).toBe(130);
    expect(json).toEqual(failure('OPERATION_CANCELLED'));
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  });

  it('reports what is missing', async () => {
    const sdk = new FakeSdk();
    expect((await sdk.run(['build', '--json'])).json).toEqual(failure('PROJECT_NOT_FOUND'));
    sdk.files({ 'shop/settings.gradle': '' });
    expect((await sdk.run(['build', '--json'], { PATH: '/nowhere' })).json).toEqual(
      failure('GRADLE_NOT_FOUND'),
    );
  });
});

/** `stat -c` and `find -printf` differ on macOS, where the fake device would not behave like Android. */
const files = describe.skipIf(process.platform !== 'linux').concurrent;

files('files', () => {
  it('copies, lists, moves and deletes', async () => {
    const sdk = new FakeSdk({ devices: [phone()] });
    const name = `it's a "photo" $1.jpg`;
    sdk.files({ [name]: 'abc', 'tree/sub/file.txt': 'x', 'tree/top.txt': 'yy' });
    expect((await sdk.run(['file', 'push', name, '--json'])).json).toMatchObject({
      success: true,
      transfer: { target: `/sdcard/Download/${name}`, files: 1, bytes: 3 },
    });
    expect((await sdk.run(['file', 'push', 'tree', '/sdcard/', '--json'])).json).toMatchObject({
      transfer: { target: '/sdcard/tree', files: 2, bytes: 3 },
    });
    expect((await sdk.run(['file', 'list', '/sdcard/tree', '--json'])).json).toMatchObject({
      entries: [
        { name: 'sub', type: 'directory' },
        { name: 'top.txt', type: 'file', size: 2 },
      ],
    });
    const moved = await sdk.run(['file', 'move', `/sdcard/Download/${name}`, '/sdcard/tree/p.jpg', '--json']);
    expect(moved.json).toMatchObject({ target: '/sdcard/tree/p.jpg' });
    expect(
      (await sdk.run(['file', 'move', '/sdcard/tree/top.txt', '/sdcard/tree/p.jpg', '--json'])).json,
    ).toEqual(failure('FILE_EXISTS'));
    expect(
      (await sdk.run(['file', 'pull', '/sdcard/tree/p.jpg', 'back/x.jpg', '--json'])).json,
    ).toMatchObject({ transfer: { target: join(sdk.home, 'back/x.jpg'), bytes: 3 } });
    expect(readFileSync(join(sdk.home, 'back/x.jpg'), 'utf8')).toBe('abc');

    const remove = ['file', 'delete', '/sdcard/tree', '--json'];
    expect((await sdk.run([...remove, '--recursive'])).json).toEqual(failure('CONFIRMATION_REQUIRED'));
    expect((await sdk.run([...remove, '--yes'])).json).toEqual(failure('INVALID_ARGUMENT'));
    expect((await sdk.run([...remove, '--recursive', '--yes'])).json).toMatchObject({ success: true });
    expect((await sdk.run(['file', 'info', '/sdcard/tree', '--json'])).json).toEqual(
      failure('FILE_NOT_FOUND'),
    );
  });

  it('leaves the old file alone when a transfer fails', async () => {
    const sdk = new FakeSdk({ devices: [phone({ transfer: 'fails' })] });
    sdk.files({ 'a.txt': 'new', 'sdk/sdcard/Download/a.txt': 'old' });
    expect((await sdk.run(['file', 'push', 'a.txt', '--json'])).json).toEqual(failure('FILE_WRITE_FAILED'));
    expect(readFileSync(join(sdk.sdk, 'sdcard/Download/a.txt'), 'utf8')).toBe('old');
    expect(readdirSync(join(sdk.sdk, 'sdcard/Download'))).toEqual(['a.txt']);
  });

  it('never deletes all of shared storage', async () => {
    const sdk = new FakeSdk({ devices: [phone()] });
    for (const path of ['/sdcard', '/sdcard/', '/sdcard/Download/..', '/']) {
      const { json } = await sdk.run(['file', 'delete', path, '--recursive', '--yes', '--json']);
      expect(json).toEqual(failure('INVALID_ARGUMENT'));
    }
    expect(existsSync(join(sdk.sdk, 'sdcard/Download'))).toBe(true);
  });
});

suite('ports', () => {
  it('adds, lists and removes rules', async () => {
    const sdk = new FakeSdk({
      devices: [phone(), phone({ serial: 'OTHER', forward: [['tcp:9000', 'tcp:9000']] })],
    });
    const run = (...args: string[]) => sdk.run(['network', ...args, '--device', 'PHONE1', '--json']);
    const reverse = { direction: 'reverse', computer: 'tcp:3000', device: 'tcp:8000' };
    const forward = { direction: 'forward', computer: 'tcp:40123', device: 'localabstract:chrome' };
    expect((await run('reverse', '8000', '3000')).json).toMatchObject({ rule: reverse });
    expect((await run('forward', '0', 'localabstract:chrome')).json).toMatchObject({ rule: forward });
    expect((await run('list')).json).toMatchObject({ rules: [forward, reverse] });
    expect((await run('forward', '9000')).json).toEqual(failure('PORT_UNAVAILABLE'));
    expect((await run('reverse', '80')).json).toEqual(failure('PORT_UNAVAILABLE'));
    expect((await run('remove', '5000')).json).toEqual(failure('PORT_RULE_NOT_FOUND'));
    expect((await run('remove', '8000')).json).toMatchObject({ removed: [reverse] });
    expect((await run('remove', '--all')).json).toMatchObject({ removed: [forward] });
    // Rules of other devices are none of its business.
    expect(sdk.read().devices[1]?.forward).toHaveLength(1);
  });
});

suite('SDK packages', () => {
  it('searches, updates and removes', async () => {
    const sdk = new FakeSdk();
    sdk.installPackage('platforms;android-36');
    const search = await sdk.run(['sdk', 'search', 'platforms;android-3', '--json']);
    expect(search.json.packages).toContainEqual(
      expect.objectContaining({ path: 'platforms;android-36', version: '2.0.0', installed: '1' }),
    );
    expect((await sdk.run(['sdk', 'update', '--json', '--yes'])).json).toEqual(
      failure('LICENSES_NOT_ACCEPTED'),
    );
    const change = { path: 'platforms;android-36', from: '1', to: '2.0.0' };
    expect((await sdk.run(['sdk', 'update', '--json', '--accept-licenses'])).json).toMatchObject({
      updates: [change],
    });
    const uninstall = ['sdk', 'uninstall', 'platforms;android-36', '--json'];
    expect((await sdk.run(uninstall)).json).toEqual(failure('CONFIRMATION_REQUIRED'));
    expect((await sdk.run([...uninstall, '--yes'])).json).toMatchObject({ success: true });
    expect(existsSync(join(sdk.sdk, 'platforms/android-36'))).toBe(false);
    expect((await sdk.run([...uninstall, '--yes'])).json).toEqual(failure('SDK_PACKAGE_NOT_FOUND'));
  });

  it('plans a setup without changing anything', async () => {
    const sdk = new FakeSdk();
    const { json } = await sdk.run(['setup', '--dry-run', '--json']);
    expect(json).toMatchObject({ success: true, dryRun: true });
    expect(JSON.stringify(json)).toContain('system-images;android-36');
    expect((await sdk.run(['setup', '--json', '--yes'])).json).toEqual(failure('LICENSES_NOT_ACCEPTED'));
    expect(existsSync(join(sdk.sdk, 'platforms'))).toBe(false);
  });
});

suite('saved states and copies of emulators', () => {
  const image = 'system-images;android-36;google_apis;x86_64';
  const emulator = async (sdk: FakeSdk) => {
    sdk.installPackage(image);
    const created = await sdk.run(['emulator', 'create', 'one', '--image', image, '--json']);
    expect(created.json).toMatchObject({ success: true });
    return join(sdk.home, '.android/avd/one.avd');
  };

  it('saves, loads and deletes snapshots', async () => {
    const sdk = new FakeSdk();
    await emulator(sdk);
    const run = (action: string, ...args: string[]) =>
      sdk.run(['emulator', 'snapshot', action, 'one', ...args, '--json']);
    expect((await run('save', 'clean')).json).toEqual(failure('EMULATOR_NOT_RUNNING'));
    await sdk.run(['emulator', 'start', 'one', '--wait', '--json']);
    expect((await run('save', 'clean')).json).toMatchObject({ snapshot: { name: 'clean' } });
    expect((await run('list')).json).toMatchObject({ snapshots: [{ name: 'clean' }] });
    expect((await run('load', 'other', '--yes')).json).toEqual(failure('SNAPSHOT_NOT_FOUND'));
    expect((await run('load', 'clean')).json).toEqual(failure('CONFIRMATION_REQUIRED'));
    expect((await run('load', 'clean', '--yes')).json).toMatchObject({ device: { status: 'ready' } });
    const state = sdk.read();
    for (const device of state.devices) device.snapshots = 'fail';
    sdk.write(state);
    expect((await run('save', 'again')).json).toMatchObject({
      error: { code: 'SNAPSHOT_FAILED', message: expect.stringContaining('does not support snapshots') },
    });
    for (const device of state.devices) delete device.snapshots;
    sdk.write(state);
    expect((await run('delete', 'clean', '--yes')).json).toMatchObject({ success: true });
    expect((await run('list')).json).toMatchObject({ snapshots: [] });
  });

  it('changes, copies and resets only a stopped emulator', async () => {
    const sdk = new FakeSdk();
    const directory = await emulator(sdk);
    const configured = await sdk.run(['emulator', 'configure', 'one', '--ram', '4096', '--json']);
    expect(configured.json).toMatchObject({ emulator: { ramMb: 4096 } });
    writeFileSync(join(directory, 'userdata-qemu.img'), 'apps');
    expect((await sdk.run(['emulator', 'clone', 'one', 'two', '--json'])).json).toMatchObject({
      emulator: { name: 'two', ramMb: 4096, systemImage: image },
    });
    expect(existsSync(join(sdk.home, '.android/avd/two.avd/userdata-qemu.img'))).toBe(false);

    await sdk.run(['emulator', 'start', 'one', '--wait', '--json']);
    const reset = ['emulator', 'reset', 'one', '--json', '--yes'];
    expect((await sdk.run(reset)).json).toMatchObject({ success: false });
    expect(existsSync(join(directory, 'userdata-qemu.img'))).toBe(true);
    await sdk.run(['emulator', 'stop', 'one', '--json']);
    expect((await sdk.run(reset)).json).toMatchObject({ success: true });
    expect(existsSync(join(directory, 'userdata-qemu.img'))).toBe(false);
    expect(readFileSync(join(directory, 'config.ini'), 'utf8')).toMatch(/hw\.ramSize *= *4096/);
  });
});
