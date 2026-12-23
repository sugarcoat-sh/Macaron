import { describe, expect, it } from 'vitest';
import { snapshotResult } from '../../src/emulators.ts';
import { devicePath, fileError, parseStat } from '../../src/files.ts';
import { parseAdoptium } from '../../src/java.ts';
import { parseEndpoint, parseForwards, parseReverses } from '../../src/network.ts';
import { parseLegacyPackageListing, parsePackageListing, parseRepositoryIndex } from '../../src/sdk.ts';
import { fixture } from '../support.ts';

describe('files', () => {
  it('reads names with quotes, links and line breaks', () => {
    // Printed by toybox on Android 11.
    const entries = parseStat(
      [
        "regular file|3|1797994216|600|u0_a129|u0_a129|/sdcard/Download/a b/it's é.txt",
        "symbolic link|18|1797994217|777|shell|shell|/data/local/tmp/link -> '/sdcard/Download'",
        'regular empty file|0|1797994217|666|shell|shell|/data/local/tmp/new',
        'line',
        'directory|4096|1797994172|2771|media_rw|media_rw|/sdcard/Android',
        '',
      ].join('\n'),
    );
    expect(entries.map(({ name, type, size, target }) => [name, type, size, target])).toEqual([
      ["it's é.txt", 'file', 3, null],
      ['link', 'symlink', 18, '/sdcard/Download'],
      ['new\nline', 'file', 0, null],
      ['Android', 'directory', 4096, null],
    ]);
    expect(entries[0]).toMatchObject({ modifiedAt: '2026-12-23T02:50:16.000Z', mode: '600' });
  });

  it('normalises paths and refuses relative ones', () => {
    expect(devicePath('/sdcard/a/../b/')).toBe('/sdcard/b');
    expect(devicePath('/')).toBe('/');
    expect(() => devicePath('Download')).toThrow(/absolute/);
  });

  it.each([
    [
      "adb: error: failed to copy 'a' to '/system/a': remote couldn't create file: Read-only file system",
      'PERMISSION_DENIED',
    ],
    ["adb: error: failed to stat remote object '/x': No such file or directory", 'FILE_NOT_FOUND'],
    ["mkdir: '/sdcard/x': File exists", 'FILE_EXISTS'],
    [
      `adb: error: failed to copy 'a/./x"y' to '/sdcard/a/./x"y': remote couldn't create file: Operation not permitted`,
      'INVALID_ARGUMENT',
    ],
    ["mv: '/x': Operation not permitted", 'PERMISSION_DENIED'],
    ['adb: error: something new', 'FILE_TRANSFER_FAILED'],
  ])('translates %s', (message, code) => {
    expect(fileError(message, '/x', 'write').code).toBe(code);
  });
});

describe('ports', () => {
  it('accepts ports and addresses', () => {
    expect(parseEndpoint(3000)).toBe('tcp:3000');
    expect(parseEndpoint('localabstract:chrome_devtools_remote')).toBe(
      'localabstract:chrome_devtools_remote',
    );
    for (const bad of ['99999', '-1', 'tcp:x', 'http://x', '']) expect(() => parseEndpoint(bad)).toThrow();
  });

  it('reads rules, whose columns differ by direction', () => {
    const forwards = 'emulator-5554 tcp:44561 tcp:3000\nPHONE tcp:8080 localabstract:chrome\n\n';
    expect(parseForwards(forwards, 'PHONE')).toEqual([
      { direction: 'forward', computer: 'tcp:8080', device: 'localabstract:chrome' },
    ]);
    expect(parseForwards(forwards)).toHaveLength(2);
    expect(parseReverses('host-14 tcp:42573 tcp:3001\n\n')).toEqual([
      { direction: 'reverse', computer: 'tcp:3001', device: 'tcp:42573' },
    ]);
  });
});

describe('SDK repository', () => {
  it('lists available packages with the Android CLI', () => {
    const packages = parsePackageListing(fixture('android-sdk-list.txt'));
    expect(packages.find((entry) => entry.path === 'platforms;android-36')).toEqual({
      path: 'platforms;android-36',
      version: '2.0.0',
      description: 'Android SDK Platform 36',
      installed: '2.0.0',
    });
    expect(packages.find((entry) => entry.path === 'platforms;android-37.0')?.installed).toBe(null);
  });

  it('lists available packages with the old sdkmanager', () => {
    const packages = parseLegacyPackageListing(fixture('sdkmanager-list.txt'));
    expect(packages.find((entry) => entry.path === 'platform-tools')).toEqual({
      path: 'platform-tools',
      version: '37.0.3',
      description: 'Android SDK Platform-Tools',
      installed: '37.0.3',
    });
    expect(packages.find((entry) => entry.path === 'cmdline-tools;latest')?.installed).toBe(null);
  });

  it.each([
    ['linux', 'x64', 'linux'],
    ['darwin', 'arm64', 'mac_arm64'],
    ['darwin', 'x64', 'mac_x86_64'],
    ['win32', 'x64', 'win'],
  ] as const)('finds the command-line tools for %s on %s', (platform, arch, name) => {
    const tools = parseRepositoryIndex(fixture('repository-cmdline-tools.xml'), { platform, arch });
    expect(tools).toMatchObject({
      version: '24.0',
      url: `https://dl.google.com/android/repository/commandlinetools-${name}-17093898_latest.zip`,
      sha1: expect.stringMatching(/^[0-9a-f]{40}$/),
    });
  });

  it('reads JDK releases', () => {
    expect(parseAdoptium(fixture('adoptium.json'))).toMatchObject({
      name: 'jdk-21.0.13.1+2',
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      bytes: 207869899,
    });
    expect(parseAdoptium('[]')).toBeUndefined();
  });
});

it('tells from the output of an emulator whether a snapshot was loaded', () => {
  const failed = "INFO | Loading snapshot 'clean'...\nWARNING | Failed to load snapshot 'clean'\n";
  expect(snapshotResult(failed, 'clean')).toBe('failed');
  expect(snapshotResult(failed, 'other')).toBeUndefined();
});
