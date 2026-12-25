import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { lockOwner } from '../../../core/src/lock.ts';
import { APP, type FakeDevice, FakeSdk, IMAGE, phone } from './fake-sdk.ts';

const failure = (code: string) => ({ success: false, error: expect.objectContaining({ code }) });

afterAll(() => FakeSdk.cleanUp());

/** For what a test brings about itself, rather than having it happen at some time that a slow computer may miss. */
const NEVER_MS = 3_600_000;

/** Waits until a process has printed something from now on. */
async function prints(stream: Readable | null, text: string): Promise<void> {
  let output = '';
  await new Promise<void>((resolve, reject) => {
    const read = (chunk: Buffer) => {
      output += chunk;
      if (output.includes(text)) finish(resolve);
    };
    const end = () => finish(() => reject(new Error(`It ended without printing ${text}: ${output}`)));
    const finish = (settle: () => void) => {
      stream?.off('data', read).off('close', end);
      settle();
    };
    stream?.on('data', read).once('close', end);
  });
}

/** The fake tools are shell scripts. */
const suite = describe.skipIf(process.platform === 'win32').concurrent;

suite('updating', () => {
  it('leaves a copy that runs from its source alone', async () => {
    const server = createServer((_, response) => {
      response.writeHead(302, { location: '/releases/tag/v99.0.0' }).end();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    try {
      const sdk = new FakeSdk();
      sdk.env.MACARON_RELEASES_URL = `http://127.0.0.1:${port}/releases`;
      const { json } = await sdk.run(['update', '--check', '--json']);
      expect(json).toMatchObject({ success: true, latest: '99.0.0', available: true, updated: false });
      if (process.env.MACARON_BIN) return;
      const refused = await sdk.run(['update', '--json']);
      expect(refused.json).toEqual(failure('UPDATE_NOT_POSSIBLE'));
    } finally {
      server.close();
    }
  });
});

suite('devices', () => {
  it('distinguishes ready, booting, offline and unauthorised devices', async () => {
    const sdk = new FakeSdk({
      devices: [
        phone({ serial: 'READY' }),
        phone({ serial: 'BOOTING', bootAt: Date.now() + 60_000 }),
        phone({ serial: 'OFFLINE', state: 'offline' }),
        phone({ serial: 'NEW', state: 'unauthorized' }),
      ],
    });
    const { json, exitCode } = await sdk.run(['device', 'list', '--json']);
    expect(exitCode).toBe(0);
    const devices = json.devices as unknown as { id: string; status: string }[];
    expect(devices.map(({ id, status }) => [id, status])).toEqual([
      ['READY', 'ready'],
      ['BOOTING', 'booting'],
      ['OFFLINE', 'offline'],
      ['NEW', 'unauthorized'],
    ]);
    expect(devices[0]).toMatchObject({
      name: 'Acme Fake Phone',
      apiLevel: 36,
      kind: 'physical',
      connection: 'usb',
    });
  });

  it('refuses to guess between several devices', async () => {
    const sdk = new FakeSdk({ devices: [phone({ serial: 'A' }), phone({ serial: 'B' })] });
    const { json, exitCode } = await sdk.run(['app', 'list', '--json']);
    expect(exitCode).toBe(4);
    expect(json).toMatchObject({
      success: false,
      error: { code: 'MULTIPLE_DEVICES', details: { devices: ['A', 'B'] } },
    });
    expect((await sdk.run(['app', 'list', '--json', '--device', 'B'])).exitCode).toBe(0);
    expect((await sdk.run(['app', 'list', '--json'], { MACARON_DEVICE: 'B' })).exitCode).toBe(0);
  });

  it('remembers aliases and the default device', async () => {
    const sdk = new FakeSdk({
      devices: [phone({ serial: 'A' }), phone({ serial: 'emulator-5554', avd: 'pixel' })],
    });
    expect((await sdk.run(['device', 'alias', 'test-phone', 'emulator-5554', '--json'])).json).toMatchObject({
      device: { name: 'test-phone' },
    });
    expect((await sdk.run(['device', 'use', 'test-phone', '--json'])).json).toMatchObject({
      stored: 'test-phone',
    });
    // Emulators get another serial when started again. The alias has to follow.
    sdk.write({ devices: [phone({ serial: 'A' }), phone({ serial: 'emulator-5560', avd: 'pixel' })] });
    expect(
      (await sdk.run(['device', 'shell', '--json', '--', 'getprop sys.boot_completed'])).json,
    ).toMatchObject({ stdout: '1\n' });
    expect(sdk.calls('adb').at(-1)?.[1]).toBe('emulator-5560');
  });

  it.each([
    ['unauthorized', 'DEVICE_UNAUTHORIZED'],
    ['offline', 'DEVICE_OFFLINE'],
  ])('does not act on a device that is %s', async (state, code) => {
    const sdk = new FakeSdk({ devices: [phone({ state })] });
    const { json, exitCode } = await sdk.run(['app', 'list', '--json']);
    expect(json).toEqual(failure(code));
    expect(exitCode).toBe(4);
  });

  it('does not install on a device that is still booting', async () => {
    const sdk = new FakeSdk({ devices: [phone({ bootAt: Date.now() + 60_000 })] });
    writeFileSync(join(sdk.home, 'app.apk'), '');
    expect((await sdk.run(['app', 'install', 'app.apk', '--json'])).json).toEqual(
      failure('DEVICE_NOT_READY'),
    );
    expect(sdk.calls('adb').some((call) => call.includes('install'))).toBe(false);
  });

  it('reports a refused connection, which adb does not', async () => {
    const sdk = new FakeSdk();
    expect((await sdk.run(['device', 'connect', '10.0.0.1:5555', '--json'])).json).toEqual(
      failure('DEVICE_CONNECTION_FAILED'),
    );
    expect((await sdk.run(['device', 'connect', '--json', '--', '-x'])).json).toEqual(
      failure('INVALID_ARGUMENT'),
    );
  });

  const WIRELESS = {
    name: 'adb-R5CT-x1y2z3',
    address: '10.0.0.1:37099',
    device: { props: { 'ro.serialno': 'R5CT' } },
  };
  const FOUND = `${WIRELESS.name}._adb-tls-connect._tcp`;

  it('connects to a device it paired with, once', async () => {
    const pair = async (discovered: boolean) => {
      const sdk = new FakeSdk({ network: { ...WIRELESS, discovered } });
      const paired = await sdk.run(['device', 'pair', '10.0.0.1:41235', '--json'], {
        MACARON_PAIRING_CODE: '123456',
      });
      return { sdk, paired: paired.json };
    };
    // Either adb does so by itself, or it knows the address.
    const [found, known] = await Promise.all([pair(true), pair(false)]);
    expect(found.paired).toMatchObject({ device: { id: FOUND, serial: 'R5CT', status: 'ready' } });
    expect(known.paired).toMatchObject({ device: { id: WIRELESS.address, serial: 'R5CT' } });

    // Connecting by address as well does not make it two.
    const { sdk } = found;
    const again = await sdk.run(['device', 'connect', WIRELESS.address, '--json']);
    expect(again.json).toMatchObject({ device: { id: FOUND } });
    expect(sdk.read().devices.map(({ serial }) => serial)).toEqual([FOUND]);
  });

  it('takes two connections to a device for one, and ends both', async () => {
    const both = [WIRELESS.address, FOUND].map((serial) => phone({ serial, ...WIRELESS.device }));
    const sdk = new FakeSdk({ devices: both, network: WIRELESS });
    expect((await sdk.run(['device', 'list', '--json'])).json).toMatchObject({ devices: [{ id: FOUND }] });
    // Without --device, there is no doubt about which one is meant. Both names work.
    expect((await sdk.run(['app', 'list', '--json'])).json).toMatchObject({ success: true });
    const other = await sdk.run(['app', 'launch', APP, '--device', WIRELESS.address, '--json']);
    expect(other.json).toMatchObject({ device: WIRELESS.address });
    const ended = await sdk.run(['device', 'disconnect', FOUND, '--json']);
    expect(ended.json).toMatchObject({ reconnects: true });
    expect(sdk.read().devices).toEqual([]);
  });

  it('sends the pairing code over stdin and never shows it', async () => {
    const sdk = new FakeSdk({ network: { ...WIRELESS, discovered: true } });
    const good = await sdk.run(['device', 'pair', '10.0.0.1:5555', '--json'], {
      MACARON_PAIRING_CODE: '123456',
    });
    expect(good.json).toMatchObject({ success: true });
    const bad = await sdk.run(['device', 'pair', '10.0.0.1:5555', '--json', '--verbose'], {
      MACARON_PAIRING_CODE: '654321',
    });
    expect(bad.json).toEqual(failure('DEVICE_CONNECTION_FAILED'));
    expect(bad.stdout + bad.stderr + readFileSync(join(sdk.sdk, 'calls.log'), 'utf8')).not.toMatch(
      /654321|123456/,
    );
  });

  it('streams connection events, including the end of a boot', async () => {
    const sdk = new FakeSdk({ devices: [phone({ bootAt: Date.now() + NEVER_MS })] });
    const { child, done } = sdk.spawn(['device', 'watch', '--json']);
    await prints(child.stdout, '"connected"');
    sdk.write({ devices: [phone()] });
    await prints(child.stdout, '"changed"');
    sdk.write({ devices: [] });
    await prints(child.stdout, '"disconnected"');
    child.kill('SIGINT');
    const events = (await done).stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(events.slice(0, 3).map((event) => [event.type, event.device?.status])).toEqual([
      ['connected', 'booting'],
      ['changed', 'ready'],
      ['disconnected', 'disconnected'],
    ]);
  });
});

suite('environment', () => {
  it('explains a missing SDK', async () => {
    const sdk = new FakeSdk();
    const env = { ANDROID_HOME: '', PATH: '/nonexistent' };
    const { json, exitCode } = await sdk.run(['sdk', 'info', '--json'], env);
    // A machine-wide SDK, as on CI runners, is legitimately found.
    if (json.success) return;
    expect(json).toEqual(failure('SDK_NOT_FOUND'));
    expect(exitCode).toBe(3);
  });

  it('explains a missing tool and how to install it', async () => {
    const sdk = new FakeSdk({}, { tools: ['adb', 'android'] });
    writeFileSync(join(sdk.home, 'x'), '');
    const { json, exitCode } = await sdk
      .run(['raw', 'emulator', '--', '-help'], { PATH: '/nonexistent' })
      .then(async (raw) => ({
        json: (await sdk.run(['doctor', '--json'], { PATH: '/nonexistent' })).json,
        exitCode: raw.exitCode,
      }));
    expect(exitCode).toBe(3);
    expect(json.checks).toContainEqual(
      expect.objectContaining({
        id: 'emulator',
        status: 'warn',
        suggestion: 'Install it: macaron sdk install emulator',
      }),
    );
  });

  it('reports an ADB server that does not start', async () => {
    const sdk = new FakeSdk({ adb: 'no-server' });
    expect((await sdk.run(['device', 'list', '--json'])).json).toEqual(failure('ADB_SERVER_FAILED'));
    const doctor = await sdk.run(['doctor', '--strict', '--json']);
    expect(doctor.json).toEqual(failure('ENVIRONMENT_UNHEALTHY'));
    expect(doctor.exitCode).toBe(3);
  });

  it('treats unreadable ADB output as no devices', async () => {
    const sdk = new FakeSdk({ adb: 'garbage' });
    expect((await sdk.run(['device', 'list', '--json'])).json).toEqual({ success: true, devices: [] });
  });

  it('installs packages only once the licence is accepted, and without reporting usage', async () => {
    const sdk = new FakeSdk();
    const refused = await sdk.run(['sdk', 'install', IMAGE, '--json', '--yes']);
    expect(refused.json).toEqual(failure('LICENSES_NOT_ACCEPTED'));
    const { json, stderr } = await sdk.run([
      'sdk',
      'install',
      IMAGE,
      '--json',
      '--verbose',
      '--accept-licenses',
    ]);
    expect(json).toMatchObject({ success: true, packages: [{ path: IMAGE, version: '1' }] });
    expect(JSON.parse(stderr.trim())).toMatchObject({
      type: 'progress',
      operation: 'sdk.install',
      percent: 50,
    });
    expect(sdk.calls('android')).toEqual([
      ['--no-metrics', `--sdk=${sdk.sdk}`, 'sdk', 'install', IMAGE.replaceAll(';', '/')],
    ]);
  });

  it.each(['fails', 'incomplete'] as const)('notices when an install %s', async (install) => {
    const sdk = new FakeSdk({ install });
    expect((await sdk.run(['sdk', 'install', 'emulator-x', '--json', '--accept-licenses'])).json).toEqual(
      failure('SDK_INSTALL_FAILED'),
    );
  });
});

suite('emulators', () => {
  const create = async (sdk: FakeSdk, ...names: string[]) => {
    sdk.installPackage(IMAGE);
    for (const name of names) {
      const { json } = await sdk.run(['emulator', 'create', name, '--image', IMAGE, '--json']);
      expect(json).toMatchObject({ success: true });
    }
  };

  it('creates with custom hardware', async () => {
    const sdk = new FakeSdk();
    sdk.installPackage(IMAGE);
    const args = [
      'emulator',
      'create',
      'pixel',
      '--image',
      IMAGE,
      '--ram',
      '3072',
      '--cores',
      '2',
      '--resolution',
      '720x1280',
      '--density',
      '320',
      '--json',
    ];
    expect((await sdk.run(args)).json).toMatchObject({
      emulator: {
        name: 'pixel',
        ramMb: 3072,
        cpuCores: 2,
        screen: { width: 720, height: 1280, density: 320 },
        systemImageInstalled: true,
      },
    });
    expect((await sdk.run(args)).json).toEqual(failure('EMULATOR_EXISTS'));
    const bad = await sdk.run([
      'emulator',
      'create',
      'other',
      '--image',
      IMAGE,
      '--profile',
      'nope',
      '--json',
    ]);
    expect(bad.json).toMatchObject({
      error: { code: 'EMULATOR_CREATE_FAILED', suggestion: expect.stringContaining('profiles') },
    });
  });

  it('suggests the exact system image to install', async () => {
    const sdk = new FakeSdk();
    const { json, exitCode } = await sdk.run(['emulator', 'create', 'pixel', '--image', IMAGE, '--json']);
    expect(json).toMatchObject({
      error: {
        code: 'SYSTEM_IMAGE_NOT_FOUND',
        suggestion: `Install one with: macaron sdk install "${IMAGE}"`,
      },
    });
    expect(exitCode).toBe(3);
  });

  it('starts, waits for Android rather than ADB, reuses and stops', async () => {
    const sdk = new FakeSdk({
      emulator: { adbAfter: 300, bootAfter: NEVER_MS, servicesAfter: NEVER_MS },
    });
    await create(sdk, 'pixel');
    const start = ['emulator', 'start', 'pixel', '--wait', '--headless', '--json', '--verbose'];
    const { child, done } = sdk.spawn(start);
    const change = (values: Partial<FakeDevice>) => {
      const state = sdk.read();
      Object.assign(state.devices[0] ?? {}, values);
      sdk.write(state);
    };
    await prints(child.stderr, '"booting"');
    change({ bootAt: 0 });
    // Not ready yet, although the boot is over.
    await prints(child.stderr, '"starting-services"');
    change({ servicesAt: 0 });
    const { json, stderr } = await done;
    expect(json).toMatchObject({
      success: true,
      device: { name: 'pixel', apiLevel: 36, status: 'ready', kind: 'emulator' },
    });
    const stages = stderr
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).stage as string);
    expect(stages[0]).toBe('launching');
    expect(stages.slice(-3)).toEqual(['booting', 'starting-services', 'ready']);
    const id = (json.device as unknown as { id: string }).id;
    expect(sdk.read().devices[0]?.args).toEqual([
      '-avd',
      'pixel',
      '-port',
      id.replace('emulator-', ''),
      '-no-window',
      '-no-audio',
      '-no-boot-anim',
    ]);

    // More than one if another program took the port in the meantime.
    const launches = sdk.calls('emulator').length;
    expect((await sdk.run(['emulator', 'start', 'pixel', '--wait', '--json'])).json).toMatchObject({
      device: { id },
    });
    expect(sdk.calls('emulator')).toHaveLength(launches);
    expect((await sdk.run(['emulator', 'delete', 'pixel', '--yes', '--json'])).json).toEqual(
      failure('EMULATOR_RUNNING'),
    );

    expect((await sdk.run(['emulator', 'stop', '--json'])).json).toMatchObject({
      emulator: { name: 'pixel', running: false },
    });
    // Only finished once the process has ended, so that it can be started again straight away.
    const lock = join(sdk.home, '.android/avd/pixel.avd/hardware-qemu.ini.lock');
    expect(existsSync(lock)).toBe(true);
    expect(await lockOwner(lock)).not.toBe('running');
    expect((await sdk.run(['emulator', 'delete', 'pixel', '--yes', '--json'])).json).toMatchObject({
      success: true,
    });
    expect((await sdk.run(['emulator', 'list', '--json'])).json).toEqual({ success: true, emulators: [] });
  });

  it('runs two at once, even when started together, and stops only the one named', async () => {
    const sdk = new FakeSdk();
    await create(sdk, 'one', 'two');
    const results = await Promise.all(
      ['one', 'two'].map((name) => sdk.run(['emulator', 'start', name, '--wait', '--json'])),
    );
    for (const { json } of results) expect(json).toMatchObject({ success: true });
    const devices = results.map(({ json }) => json.device as unknown as { id: string; name: string });
    expect(devices.map((device) => device.name)).toEqual(['one', 'two']);
    expect(devices[0]?.id).not.toBe(devices[1]?.id);
    await sdk.run(['emulator', 'stop', 'one', '--json']);
    expect(sdk.read().devices.map((device) => device.avd)).toEqual(['two']);
  });

  it('gives up on a boot that takes too long, leaving the emulator running', async () => {
    const sdk = new FakeSdk({ emulator: { bootAfter: 60_000 } });
    await create(sdk, 'slow');
    const { json, exitCode } = await sdk.run([
      'emulator',
      'start',
      'slow',
      '--wait',
      '--timeout',
      '1s',
      '--json',
    ]);
    expect(json).toMatchObject({
      error: { code: 'EMULATOR_BOOT_TIMEOUT', details: { stage: 'booting', running: true } },
    });
    expect(exitCode).toBe(5);
    expect(sdk.read().devices).toHaveLength(1);
  });

  it('stops an emulator it started when cancelled', async () => {
    const sdk = new FakeSdk({ emulator: { bootAfter: 60_000 } });
    await create(sdk, 'pixel');
    const { child, done } = sdk.spawn(['emulator', 'start', 'pixel', '--wait', '--json']);
    await expect.poll(() => sdk.read().devices.length, { timeout: 10_000 }).toBe(1);
    child.kill('SIGINT');
    const { json, exitCode } = await done;
    expect(json).toEqual(failure('OPERATION_CANCELLED'));
    expect(exitCode).toBe(130);
    expect(sdk.read().devices).toHaveLength(0);
  });

  it.each([
    [
      'at launch',
      { exit: 'ERROR        | x86_64 emulation currently requires hardware acceleration!' },
      /acceleration/,
    ],
    ['while booting', { bootAfter: 60_000, dieAfter: 1200 }, /gfxstream crashed/],
  ])('explains an emulator that dies %s', async (_, emulator, message) => {
    const sdk = new FakeSdk({ emulator });
    await create(sdk, 'pixel');
    const { json } = await sdk.run(['emulator', 'start', 'pixel', '--wait', '--json']);
    expect(json).toMatchObject({
      error: { code: 'EMULATOR_START_FAILED', message: expect.stringMatching(message) },
    });
  });
});

suite('apps', () => {
  it('translates install failures and suggests a way out', async () => {
    const sdk = new FakeSdk({
      devices: [phone({ installFailure: 'INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures do not match' })],
    });
    writeFileSync(join(sdk.home, 'app.apk'), '');
    const { json, exitCode } = await sdk.run(['install', 'app.apk', '--json']);
    expect(json).toMatchObject({
      error: {
        code: 'APP_INSTALL_FAILED',
        suggestion: expect.stringContaining('Uninstall'),
        details: { reason: 'INSTALL_FAILED_UPDATE_INCOMPATIBLE' },
      },
    });
    expect(exitCode).toBe(1);
  });

  it('installs split APKs together', async () => {
    const sdk = new FakeSdk({ devices: [phone()] });
    for (const name of ['base.apk', 'split_config.en.apk']) writeFileSync(join(sdk.home, name), '');
    expect((await sdk.run(['app', 'install', '.', '--json'])).json).toMatchObject({
      success: true,
      app: null,
    });
    expect(sdk.calls('adb').at(-1)).toEqual([
      '-s',
      'PHONE1',
      'install-multiple',
      '-r',
      join(sdk.home, 'base.apk'),
      join(sdk.home, 'split_config.en.apk'),
    ]);
  });

  it('launches by package through the shortcut', async () => {
    const sdk = new FakeSdk({ devices: [phone()] });
    expect((await sdk.run(['launch', APP, '--json'])).json).toEqual({
      success: true,
      launch: {
        package: APP,
        activity: `${APP}/.MainActivity`,
        pid: 100,
        launchState: 'COLD',
        totalTimeMs: 120,
      },
      device: 'PHONE1',
    });
  });

  it('publishes nothing without confirmation or a service account', async () => {
    const sdk = new FakeSdk();
    const promote = ['publish', 'promote', APP, '--from', 'internal', '--to', 'production', '--json'];
    const refused = await sdk.run(promote);
    expect(refused).toMatchObject({ json: failure('CONFIRMATION_REQUIRED'), exitCode: 2 });
    expect((await sdk.run([...promote, '--dry-run'])).json).toMatchObject({
      success: true,
      plan: { effects: expect.arrayContaining([expect.stringContaining('all users')]) },
    });
    for (const args of [
      [...promote, '--yes'],
      ['publish', 'status', APP, '--json'],
    ]) {
      const { json, exitCode } = await sdk.run(args);
      expect(json).toEqual(failure('PLAY_CREDENTIALS_REQUIRED'));
      expect(exitCode).toBe(2);
    }
    expect((await sdk.run(['publish', 'missing.aab', '--yes', '--json'])).json).toEqual(
      failure('FILE_NOT_FOUND'),
    );
  });

  it('changes nothing without confirmation or with --dry-run', async () => {
    const sdk = new FakeSdk({ devices: [phone()] });
    for (const action of ['uninstall', 'clear']) {
      const refused = await sdk.run(['app', action, APP, '--json']);
      expect(refused.json).toEqual(failure('CONFIRMATION_REQUIRED'));
      expect(refused.exitCode).toBe(2);
      expect((await sdk.run(['app', action, APP, '--json', '--yes', '--dry-run'])).json).toMatchObject({
        dryRun: true,
        plan: { summary: expect.any(String) },
      });
    }
    expect(
      sdk.calls('adb').some((call) => call.includes('uninstall') || call.join(' ').includes('pm clear')),
    ).toBe(false);
    expect((await sdk.run(['app', 'uninstall', APP, '--json', '--yes'])).json).toMatchObject({
      success: true,
    });
    expect((await sdk.run(['app', 'uninstall', APP, '--json', '--yes'])).json).toEqual(
      failure('APP_NOT_FOUND'),
    );
  });

  it('rejects package names that are not', async () => {
    const sdk = new FakeSdk({ devices: [phone()] });
    expect((await sdk.run(['app', 'stop', 'com.example;reboot', '--json'])).json).toEqual(
      failure('INVALID_ARGUMENT'),
    );
  });
});

suite('logs and screen', () => {
  it('filters by app, level and text', async () => {
    const sdk = new FakeSdk({ devices: [phone()] });
    const { json } = await sdk.run(['logs', '--app', APP, '--json']);
    expect((json.entries as unknown as { message: string }[]).map((entry) => entry.message)).toEqual([
      'created',
      'multi-line',
      'second line: ünïcödé',
    ]);
    expect(
      (await sdk.run(['logs', '--app', APP, '--level', 'warning', '--search', 'MULTI', '--json'])).json,
    ).toMatchObject({ count: 1 });
    expect((await sdk.run(['logs', '--app', APP, '--lines', '1', '--json'])).json).toMatchObject({
      count: 1,
      truncated: true,
    });
    expect((await sdk.run(['logs', '--app', 'com.missing', '--json'])).json).toEqual(
      failure('APP_NOT_FOUND'),
    );
  });

  it('follows as JSON lines for as long as asked', async () => {
    const sdk = new FakeSdk({ devices: [phone()] });
    const { stdout, exitCode } = await sdk.run([
      'logs',
      '--app',
      APP,
      '--follow',
      '--lines',
      '1',
      '--json',
      '--timeout',
      '3s',
    ]);
    const events = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(events.length).toBeGreaterThan(5);
    // The newest entry there was, once, and then the new ones.
    const messages = events.slice(0, 3).map(({ entry }) => entry.message);
    expect(messages).toEqual([expect.not.stringMatching(/^tick/), 'tick 0', 'tick 1']);
    expect(events.at(-2)).toMatchObject({ type: 'log', entry: { message: expect.stringMatching(/^tick/) } });
    expect(events.at(-1)).toEqual({ type: 'end', success: true });
    expect(exitCode).toBe(0);
  });

  it('ends a stream with an error when the device goes away', async () => {
    const sdk = new FakeSdk({ devices: [phone({ logcat: 'dies' })] });
    const { stdout, exitCode } = await sdk.run(['logs', '--follow', '--json']);
    expect(JSON.parse(stdout.trim().split('\n').at(-1) ?? '')).toMatchObject({
      type: 'error',
      success: false,
      error: { code: 'DEVICE_OFFLINE' },
    });
    expect(exitCode).toBe(4);
  });

  it('writes logs and screenshots to files', async () => {
    const sdk = new FakeSdk({ devices: [phone()] });
    expect((await sdk.run(['logs', '--app', APP, '--output', 'app.log', '--json'])).json).toMatchObject({
      file: 'app.log',
      count: 3,
    });
    expect(readFileSync(join(sdk.home, 'app.log'), 'utf8')).toMatch(/info MacaronFixture: created\n/);
    expect((await sdk.run(['screenshot', 'out/shot.png', '--json'])).json).toMatchObject({
      screenshot: { width: 1080, height: 2340 },
    });
    expect(
      readFileSync(join(sdk.home, 'out/shot.png')).equals(readFileSync(join(sdk.sdk, 'screenshot.png'))),
    ).toBe(true);
    expect((await sdk.run(['logs', '--output', 'no/such/dir/x.log', '--json'])).json).toEqual(
      failure('FILE_WRITE_FAILED'),
    );
  });

  it('does not save a truncated screenshot', async () => {
    const sdk = new FakeSdk({ devices: [phone({ screen: 'truncated' })] });
    expect((await sdk.run(['screenshot', 'shot.png', '--json'])).json).toEqual(
      failure('SCREEN_CAPTURE_FAILED'),
    );
    expect(existsSync(join(sdk.home, 'shot.png'))).toBe(false);
  });
});

suite('conventions', () => {
  it('never prints anything but JSON on stdout with --json, even for usage errors', async () => {
    const sdk = new FakeSdk();
    for (const [args, code] of [
      [['emulatr', '--json'], 'INVALID_ARGUMENT'],
      [['emulator', '--json'], 'MISSING_ARGUMENT'],
      [['emulator', 'start', '--json'], 'MISSING_ARGUMENT'],
      [['device', 'list', '--nope', '--json'], 'INVALID_ARGUMENT'],
      [['input', 'tap', 'a', '5', '--json'], 'INVALID_ARGUMENT'],
      [['logs', '--level', 'loud', '--json'], 'INVALID_ARGUMENT'],
      [['logs', '--since', 'soon', '--json', '--device', 'x'], 'DEVICE_NOT_FOUND'],
      [['device', 'list', '--timeout', 'x', '--json'], 'INVALID_ARGUMENT'],
      [['--json', 'app', 'uninstall'], 'MISSING_ARGUMENT'],
    ] as const) {
      const { json, stderr, exitCode } = await sdk.run([...args]);
      expect(json, args.join(' ')).toEqual(failure(code));
      expect(stderr).toBe('');
      expect(exitCode).not.toBe(0);
    }
  });

  it('prints errors for people on stderr', async () => {
    const { stdout, stderr, exitCode } = await new FakeSdk().run(['app', 'list']);
    expect(stdout).toBe('');
    expect(stderr).toBe(
      'Error: No Android device is connected.\nConnect a device with USB debugging enabled, or run "macaron emulator start".\n',
    );
    expect(exitCode).toBe(4);
  });

  it('passes raw arguments and exit codes through', async () => {
    const sdk = new FakeSdk({ devices: [phone()] });
    const { stdout } = await sdk.run(['raw', 'adb', '--', 'devices', '-l', '--json']);
    expect(stdout).toContain('PHONE1');
    expect(sdk.calls('adb')).toEqual([['devices', '-l', '--json']]);
    expect((await sdk.run(['shell', 'nonsense'])).exitCode).toBe(127);
  });

  it('waits for a device that is not connected yet', async () => {
    const sdk = new FakeSdk({ devices: [phone()] });
    const { done } = sdk.spawn(['device', 'wait', '--device', 'LATE', '--json']);
    await sleep(500);
    sdk.write({ devices: [phone(), phone({ serial: 'LATE' })] });
    expect((await done).json).toMatchObject({ success: true, device: { id: 'LATE' } });
    const never = await sdk.run(['device', 'wait', '--device', 'NEVER', '--timeout', '300ms', '--json']);
    expect(never).toMatchObject({ json: failure('DEVICE_WAIT_TIMEOUT'), exitCode: 5 });
  });

  it('gives up at --timeout', async () => {
    const sdk = new FakeSdk({ devices: [phone({ bootAt: Date.now() + 60_000 })] });
    const { json, exitCode } = await sdk.run(['device', 'wait', '--timeout', '500ms', '--json']);
    expect(json).toEqual(failure('DEVICE_WAIT_TIMEOUT'));
    expect(exitCode).toBe(5);
  });
});

suite('recording and mirroring', () => {
  it('records for a while, and leaves nothing on the device', async () => {
    const sdk = new FakeSdk({ devices: [phone()] });
    const { json } = await sdk.run(['screen', 'record', 'out/login.mp4', '--duration', '20s', '--json']);
    const path = join(sdk.home, 'out/login.mp4');
    expect(json).toMatchObject({ success: true, recording: { path, durationMs: 2500 } });
    expect(readdirSync(join(sdk.home, 'out'))).toEqual(['login.mp4']);
    expect(readdirSync(join(sdk.sdk, 'tmp'))).toEqual([]);
    expect(sdk.calls('adb').flat().join('\n')).toContain('--time-limit 20 ');
  });

  it.each(['SIGINT', 'timeout'])('keeps what was recorded until %s', async (reason) => {
    const sdk = new FakeSdk({ devices: [phone()] });
    const args = [
      'screen',
      'record',
      'a.mp4',
      '--json',
      ...(reason === 'timeout' ? ['--timeout', '3s'] : []),
    ];
    const { child, done } = sdk.spawn(args);
    const recording = () => sdk.calls('adb').some((call) => call.join(' ').includes('--time-limit 0 '));
    if (reason === 'SIGINT') {
      await vi.waitFor(() => expect(recording()).toBe(true), 10_000);
      // Twice, as people do.
      child.kill('SIGINT');
      await sleep(80);
      child.kill('SIGINT');
    }
    const { json, exitCode } = await done;
    expect(json).toMatchObject({ success: true, recording: { durationMs: 2500 } });
    expect(exitCode).toBe(0);
  });

  // `script` runs a command in a terminal, and has other options elsewhere.
  it.skipIf(process.platform !== 'linux')('finishes when Ctrl-C is pressed in a terminal', async () => {
    const sdk = new FakeSdk({ devices: [phone()] });
    const command = `exec ${[...sdk.command, 'screen', 'record', 'a.mp4'].map((part) => `'${part}'`).join(' ')}`;
    const child = spawn('script', ['--quiet', '--return', '--command', command, '/dev/null'], {
      cwd: sdk.home,
      env: { ...sdk.env, TERM: 'xterm', SHELL: '/bin/sh' },
    });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    const exitCode = new Promise((resolve) => child.once('close', resolve));
    await vi.waitFor(() => expect(output).toContain('Recording Acme Fake Phone'), 10_000);
    child.stdin.write('\u0003');
    expect(await exitCode).toBe(0);
    expect(output).toContain('Saved ');
    expect(existsSync(join(sdk.home, 'a.mp4'))).toBe(true);
    // The cursor is back.
    expect(output.lastIndexOf('\u001b[?25h')).toBeGreaterThan(output.lastIndexOf('\u001b[?25l'));
  });

  it('ends when the device is gone', async () => {
    const sdk = new FakeSdk({ devices: [phone()] });
    const { child, done } = sdk.spawn(['screen', 'record', 'a.mp4', '--json']);
    await vi.waitFor(
      () => expect(sdk.calls('adb').some((call) => call.join(' ').includes('--time-limit 0 '))).toBe(true),
      10_000,
    );
    await sleep(300);
    sdk.write({ devices: [] });
    child.kill('SIGINT');
    expect((await done).json).toEqual(failure('DEVICE_NOT_FOUND'));
    expect(existsSync(join(sdk.home, 'a.mp4'))).toBe(false);
  });

  it('explains why it could not record', async () => {
    for (const [recorder, args, code, message] of [
      ['fails', [], 'SCREEN_CAPTURE_FAILED', 'unable to create video/avc codec'],
      ['incomplete', ['--duration', '1s'], 'SCREEN_CAPTURE_FAILED', 'incomplete'],
      ['slow', ['--duration', '1s'], 'SCREEN_CAPTURE_FAILED', 'nothing was recorded'],
      ['old', ['--duration', '4m'], 'INVALID_ARGUMENT', 'three minutes'],
      ['old', ['--duration', 'soon'], 'INVALID_ARGUMENT', 'not a valid duration'],
      ['old', ['sdk'], 'FILE_WRITE_FAILED', 'It is a directory'],
    ] as const) {
      const sdk = new FakeSdk({ devices: [phone({ recorder })] });
      const { json } = await sdk.run([
        'screen',
        'record',
        ...(args[0] === 'sdk' ? [] : ['a.mp4']),
        ...args,
        '--json',
      ]);
      expect(json).toMatchObject({ error: { code, message: expect.stringContaining(message) } });
      expect(readdirSync(sdk.home).filter((name) => /a\.mp4|^\.macaron/.test(name))).toEqual([]);
    }
  });

  it('mirrors with scrcpy, using the same ADB', async () => {
    const without = new FakeSdk({ devices: [phone()] });
    const missing = await without.run(['screen', 'mirror', '--json'], { PATH: '/usr/bin:/bin' });
    expect(missing).toMatchObject({ json: failure('TOOL_NOT_FOUND'), exitCode: 3 });

    const sdk = new FakeSdk({ devices: [phone()] }, { tools: ['adb', 'scrcpy'] });
    const env = { PATH: `${join(sdk.sdk, 'other')}:${process.env.PATH}` };
    const { json } = await sdk.run(['screen', 'mirror', '--json', '--', '--max-size=1024'], env);
    expect(json).toEqual({ success: true, device: 'PHONE1' });
    expect(sdk.calls('scrcpy')).toEqual([
      ['--serial=PHONE1', expect.stringMatching(/^--window-title=/), '--max-size=1024'],
    ]);
    expect(readFileSync(join(sdk.sdk, 'scrcpy-adb.txt'), 'utf8')).toBe(join(sdk.sdk, 'platform-tools/adb'));

    const failed = await sdk.run(['screen', 'mirror', '--json', '--', '--fail'], env);
    expect(failed.json).toMatchObject({
      error: { code: 'TOOL_FAILED', message: expect.stringContaining('Could not find any ADB device') },
    });

    const { child, done } = sdk.spawn(['screen', 'mirror', '--json', '--', '--stay'], env);
    await vi.waitFor(() => expect(sdk.calls('scrcpy')).toHaveLength(3), 10_000);
    child.kill('SIGINT');
    expect(await done).toMatchObject({ exitCode: 0, json: { success: true } });
  });
});
