import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parseBadging,
  parseInstallFailure,
  parseLaunch,
  parsePackageDump,
  parsePackageList,
} from '../../src/apps.ts';
import { parseBattery, parseStorage } from '../../src/device.ts';
import {
  explainEmulatorExit,
  parseAvdConfig,
  parseDeviceProfiles,
  parseSizeMb,
} from '../../src/emulators.ts';
import { resolveKey } from '../../src/input.ts';
import { javaMajorVersion } from '../../src/java.ts';
import { parseLogLine } from '../../src/logs.ts';
import { extractPng, parseScreenSize } from '../../src/screen.ts';
import { parseSdkProgress } from '../../src/sdk.ts';
import { chooseSystemImage } from '../../src/system-images.ts';
import { compareVersions, parseDuration, parseProperties, updateProperties } from '../../src/util.ts';
import { fixture } from '../support.ts';

const APP = 'sh.sugarcoat.macaron.fixture';

describe('apps', () => {
  it('reads the package list', () => {
    const packages = parsePackageList(fixture('packages.txt'));
    expect(packages.length).toBeGreaterThan(50);
    expect(packages).toContainEqual({ package: APP, versionCode: 1, uid: 10130 });
  });

  it('reads dumpsys package', () => {
    expect(parsePackageDump(APP, fixture('dump-package.txt'))).toEqual({
      versionName: '1.0.1',
      versionCode: 1,
      minSdk: 24,
      targetSdk: 36,
      uid: 10130,
      debuggable: true,
      system: false,
      installedAt: '2026-12-23 02:12:47',
      updatedAt: '2026-12-23 02:12:47',
      installer: null,
      permissions: [
        { name: 'android.permission.CAMERA', granted: false, runtime: true },
        { name: 'android.permission.INTERNET', granted: true, runtime: false },
      ],
    });
    expect(parsePackageDump('com.other', fixture('dump-package.txt'))).toBeUndefined();
  });

  it('reads details of an APK', () => {
    expect(parseBadging(fixture('badging.txt'))).toEqual({
      package: APP,
      label: 'Macaron Fixture',
      versionName: '1.0.1',
      versionCode: 1,
      minSdk: 24,
      targetSdk: 36,
      launchActivity: `${APP}.MainActivity`,
    });
    expect(parseBadging('error: failed opening zip')).toBeUndefined();
  });

  it('tells a launch from a failure that exits with 0', () => {
    expect(parseLaunch(fixture('am-start.txt'))).toEqual({ launchState: 'COLD', totalTimeMs: 7192 });
    expect(parseLaunch(fixture('am-start-missing.txt')).error).toMatch(/does not exist/);
    expect(parseLaunch('java.lang.SecurityException: Permission Denial: not exported').error).toMatch(
      /Permission Denial/,
    );
    expect(
      parseLaunch('Warning: Activity not started, its current task has been brought to the front\nStatus: ok')
        .error,
    ).toBeUndefined();
  });

  it('extracts the reason for a failed install', () => {
    expect(
      parseInstallFailure(
        'adb: failed to install a.apk: Failure [INSTALL_FAILED_VERSION_DOWNGRADE: Downgrade detected]',
      ),
    ).toEqual({ reason: 'INSTALL_FAILED_VERSION_DOWNGRADE', explanation: 'Downgrade detected' });
    expect(parseInstallFailure('Failure [DELETE_FAILED_INTERNAL_ERROR]')?.explanation).toBeNull();
    expect(parseInstallFailure('Success')).toBeUndefined();
  });
});

describe('device details', () => {
  it('reads battery, storage and screen', () => {
    expect(parseBattery(fixture('battery.txt'))).toEqual({ level: 100, charging: true });
    expect(parseStorage(fixture('df.txt'))).toEqual({
      totalBytes: 10190136 * 1024,
      availableBytes: 9998160 * 1024,
    });
    expect(parseScreenSize(fixture('wm.txt'), fixture('wm.txt'))).toEqual({
      width: 1080,
      height: 2340,
      density: 440,
    });
  });

  it('prefers an overridden screen size', () => {
    expect(parseScreenSize('Physical size: 1080x2340\nOverride size: 720x1560', '')).toEqual({
      width: 720,
      height: 1560,
      density: null,
    });
  });

  it('returns null for output it cannot read', () => {
    expect([parseBattery(''), parseStorage('df: denied'), parseScreenSize('', '')]).toEqual([
      null,
      null,
      null,
    ]);
  });
});

describe('screenshots', () => {
  const png = readFileSync(join(import.meta.dirname, '../fixtures/screenshot.png'));

  it('reads the size of a real screenshot', () => {
    expect(extractPng(png)).toMatchObject({ width: 1080, height: 2340 });
  });

  it('drops warnings printed before the image', () => {
    const image = extractPng(Buffer.concat([Buffer.from('[Warning] Multiple displays were found.\n'), png]));
    expect(image?.data.equals(png)).toBe(true);
  });

  it('rejects truncated and empty output', () => {
    expect(extractPng(png.subarray(0, png.length - 100))).toBeUndefined();
    expect(extractPng(Buffer.alloc(0))).toBeUndefined();
  });
});

describe('logs', () => {
  const entries = fixture('logcat.txt').split('\n').map(parseLogLine);

  it('reads app entries, including non-ASCII text', () => {
    expect(entries.filter((entry) => entry?.tag === 'MacaronFixture')).toEqual([
      expect.objectContaining({
        level: 'info',
        message: 'created',
        uid: '10130',
        pid: 2438,
        tid: 2438,
        timestamp: '2026-12-23T02:12:56.677Z',
      }),
      expect.objectContaining({ level: 'warning', message: 'multi-line' }),
      expect.objectContaining({ level: 'warning', message: 'second line: ünïcödé' }),
    ]);
  });

  it('reads kernel entries without a tag and skips separators', () => {
    expect(entries[0]).toBeUndefined();
    expect(entries[1]).toMatchObject({
      tag: '',
      uid: 'root',
      message: expect.stringContaining('Linux version'),
    });
  });

  it('accepts entries without a uid and with an empty message', () => {
    expect(parseLogLine('1797991976.677  2438  2439 E Tag: ')).toMatchObject({
      uid: null,
      pid: 2438,
      tid: 2439,
      message: '',
    });
    expect(parseLogLine('1797991976.677  2438  2439 E Tag:')).toMatchObject({ tag: 'Tag', message: '' });
  });
});

describe('emulators', () => {
  it('reads a real config.ini', () => {
    expect(parseAvdConfig(fixture('avd-config.ini'))).toMatchObject({
      apiLevel: 30,
      abi: 'x86_64',
      services: 'none',
      profile: 'pixel_5',
      systemImage: 'system-images;android-30;default;x86_64',
      ramMb: 2048,
      cpuCores: 4,
      storageMb: 10240,
      screen: { width: 1080, height: 2340, density: 440 },
    });
  });

  it('reads Windows paths', () => {
    expect(
      parseAvdConfig('image.sysdir.1=system-images\\android-36\\google_apis\\x86_64\\').systemImage,
    ).toBe('system-images;android-36;google_apis;x86_64');
  });

  it.each([
    ['2G', 2048],
    ['1536', 1536],
    ['1536M', 1536],
    ['512 MB', 512],
    ['6442450944', 6144],
    ['junk', null],
    [undefined, null],
  ])('reads the size %s', (text, expected) => {
    expect(parseSizeMb(text)).toBe(expected);
  });

  it('reads device profiles', () => {
    const profiles = parseDeviceProfiles(fixture('avdmanager-devices.txt'));
    expect(profiles).toContainEqual({ id: 'pixel_9', name: 'Pixel 9', manufacturer: 'Google', tag: null });
    expect(profiles).toContainEqual({
      id: 'tv_1080p',
      name: 'Television (1080p)',
      manufacturer: 'Google',
      tag: 'android-tv',
    });
  });

  it('chooses the newest image for the right CPU, preferring Google APIs', () => {
    const packages = [
      'system-images;android-36;google_apis;arm64-v8a',
      'system-images;android-35;google_apis_playstore;x86_64',
      'system-images;android-35;google_apis;x86_64',
      'system-images;android-9;default;x86_64',
      'platforms;android-36',
    ].map((path) => ({ path, version: '1', description: null, location: '' }));
    expect(chooseSystemImage(packages, 'x86_64')?.path).toBe('system-images;android-35;google_apis;x86_64');
    expect(chooseSystemImage(packages, 'x86_64', 9)?.path).toBe('system-images;android-9;default;x86_64');
    expect(chooseSystemImage(packages, 'x86_64', 36)).toBeUndefined();
  });

  it('explains why the emulator exited', () => {
    expect(
      explainEmulatorExit(
        'ERROR        | x86_64 emulation currently requires hardware acceleration!\nCPU acceleration status: /dev/kvm is not found',
      ).message,
    ).toBe('Hardware acceleration is not available: /dev/kvm is not found');
    expect(explainEmulatorExit('INFO | fine\nFATAL        | Something broke').message).toBe(
      'Something broke',
    );
    expect(explainEmulatorExit('').message).toBe('The emulator exited unexpectedly.');
  });
});

describe('small helpers', () => {
  it('reads Java versions', () => {
    expect(['1.8.0_392', '17.0.21.1', '21', '22-ea', ''].map(javaMajorVersion)).toEqual([
      8,
      17,
      21,
      22,
      null,
    ]);
  });

  it('reads package manager progress', () => {
    expect(
      parseSdkProgress(
        'https://dl.google.com/platform-36_r02.zip [####    ]  42% (  62.8 MB/  62.8 MB) ETA: -----',
      ),
    ).toEqual({
      message: 'Downloading platform-36_r02.zip',
      percent: 42,
    });
    expect(parseSdkProgress('[=======      ] 25% Downloading x.zip')).toEqual({
      message: 'Downloading x.zip',
      percent: 25,
    });
    expect(parseSdkProgress('Warning: something')).toBeUndefined();
  });

  it('resolves key names', () => {
    expect(['back', 'volume-up', 'KEYCODE_ENTER', '66', 'recents'].map(resolveKey)).toEqual([
      'KEYCODE_BACK',
      'KEYCODE_VOLUME_UP',
      'KEYCODE_ENTER',
      '66',
      'KEYCODE_APP_SWITCH',
    ]);
    expect(() => resolveKey('back; reboot')).toThrow(/not a key name/);
  });

  it('reads durations', () => {
    expect(['500ms', '30s', '10m', '1.5h', '45', 'soon', ''].map(parseDuration)).toEqual([
      500,
      30_000,
      600_000,
      5_400_000,
      45_000,
      undefined,
      undefined,
    ]);
  });

  it('compares versions by number', () => {
    expect(
      ['36.0.0', '9.0.0', '36.1.0', 'android-9', 'android-36'].slice(0, 3).sort(compareVersions),
    ).toEqual(['9.0.0', '36.0.0', '36.1.0']);
  });

  it('edits properties without touching other lines', () => {
    const updated = updateProperties('# comment\na=1\nb = 2\n', { b: '3', c: '4' });
    expect(updated).toBe('# comment\na=1\nb=3\nc=4\n');
    expect(parseProperties(updated).get('b')).toBe('3');
  });
});
