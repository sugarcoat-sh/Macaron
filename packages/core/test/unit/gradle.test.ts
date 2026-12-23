import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Config } from '../../src/config.ts';
import { chooseArtifact, gradleSupportsJava, wrapperVersion } from '../../src/gradle.ts';
import {
  adviseOnBuildFailure,
  parseBuildProblems,
  parseGradleProgress,
  parseTestReport,
  parseWhatWentWrong,
} from '../../src/gradle-output.ts';
import type { Artifact } from '../../src/models.ts';
import { findProject } from '../../src/project.ts';
import { fixture, temporaryDirectory, testHost } from '../support.ts';

describe('build failures', () => {
  it('finds Java errors once, with the missing symbol', () => {
    expect(parseBuildProblems(fixture('gradle-java-error.txt'))).toEqual([
      {
        file: expect.stringMatching(/MainActivity\.java$/),
        line: 16,
        column: null,
        message: 'cannot find symbol: variable vew',
      },
    ]);
  });

  it('finds resource errors', () => {
    expect(parseBuildProblems(fixture('gradle-resource-error.txt'))).toEqual([
      {
        file: expect.stringMatching(/AndroidManifest\.xml$/),
        line: 3,
        column: 5,
        message: 'resource mipmap/nope (aka sh.sugarcoat.macaron.gradlefixture.free:mipmap/nope) not found.',
      },
    ]);
  });

  it.each([
    [
      'e: file:///app/Main.kt:12:5 Unresolved reference: x.',
      '/app/Main.kt',
      12,
      5,
      'Unresolved reference: x.',
    ],
    ['e: file:///C:/app/Main.kt:12:5 Oops', 'C:/app/Main.kt', 12, 5, 'Oops'],
    ['C:\\app\\Main.java:7: error: boom', 'C:\\app\\Main.java', 7, null, 'boom'],
    ['/app/native.cpp:3:9: error: no member', '/app/native.cpp', 3, 9, 'no member'],
  ])('reads %s', (text, file, line, column, message) => {
    expect(parseBuildProblems(text)).toEqual([{ file, line, column, message }]);
  });

  it('extracts the reason without its wrapping', () => {
    const [reason] = parseWhatWentWrong(fixture('gradle-resource-error.txt'));
    expect(reason?.split('\n').slice(0, 2)).toEqual([
      "Execution failed for task ':app:processFreeDebugResources'.",
      'Android resource linking failed',
    ]);
    expect(reason).not.toContain('Run with --stacktrace');
    expect(parseWhatWentWrong('BUILD SUCCESSFUL')).toEqual([]);
  });

  it('knows ways out', () => {
    expect(adviseOnBuildFailure('error: invalid source release: 21')).toContain('java install 21');
    expect(
      adviseOnBuildFailure(
        'some licences have not been accepted.\n     platforms;android-35 Android SDK Platform 35\n     ndk;27.0.12077973 NDK',
      ),
    ).toBe('Install what is missing: macaron sdk install "platforms;android-35" "ndk;27.0.12077973"');
    expect(adviseOnBuildFailure('anything else')).toBeUndefined();
  });
});

describe('Gradle', () => {
  it('reads progress', () => {
    expect(parseGradleProgress('> Task :app:compileDebugKotlin UP-TO-DATE')).toBe(':app:compileDebugKotlin');
    expect(parseGradleProgress('> Configure project :app')).toBe('Configuring :app');
    expect(parseGradleProgress('BUILD SUCCESSFUL in 1s')).toBeUndefined();
  });

  it('reads the wrapper version', () => {
    const url = (version: string) =>
      `distributionUrl=https\\://services.gradle.org/distributions/gradle-${version}.zip`;
    expect(wrapperVersion(url('9.9.4-bin'))).toBe('9.9.4');
    expect(wrapperVersion(url('8.14-all'))).toBe('8.14');
    expect(wrapperVersion('')).toBeUndefined();
  });

  it('knows which Java a version runs on', () => {
    expect(gradleSupportsJava('8.4', 21)).toBe(false);
    expect(gradleSupportsJava('8.5', 21)).toBe(true);
    expect(gradleSupportsJava('7.6', 17)).toBe(true);
    expect(gradleSupportsJava('8.14.3', 25)).toBe(false);
    expect(gradleSupportsJava('6.9', 11)).toBe(true);
  });

  it('picks the APK that fits a device', () => {
    const apk = (abi: string | null) => ({ abi, path: String(abi) }) as Artifact;
    const split = [apk('x86_64'), apk('arm64-v8a'), apk(null)];
    expect(chooseArtifact(split, ['arm64-v8a', 'armeabi-v7a'])?.abi).toBe('arm64-v8a');
    expect(chooseArtifact(split, ['riscv64'])?.abi).toBe(null);
    expect(chooseArtifact([apk('x86_64')], ['arm64-v8a'])).toBeUndefined();
  });
});

describe('test reports', () => {
  it('reads failures with their decoded message and trace', () => {
    const report = parseTestReport(fixture('junit-failed.xml'));
    expect(report).toMatchObject({ total: 1, failed: 1, skipped: 0 });
    expect(report.failures[0]).toMatchObject({
      className: 'sh.sugarcoat.macaron.gradlefixture.GreetingTest',
      name: 'greetsByName',
      message: 'org.junit.ComparisonFailure: expected:<H[i], Ada!> but was:<H[ello], Ada!>',
      trace: expect.stringContaining('GreetingTest.java:11'),
    });
  });

  it('reads reports of instrumented tests', () => {
    expect(parseTestReport(fixture('junit-connected.xml'))).toEqual({
      total: 1,
      failed: 0,
      skipped: 0,
      failures: [],
    });
  });

  it('counts skipped tests', () => {
    const xml =
      '<testsuite><testcase name="a &gt; b" classname="C"><skipped/></testcase><testcase name="c" classname="C"/></testsuite>';
    expect(parseTestReport(xml)).toMatchObject({ total: 2, failed: 0, skipped: 1 });
  });
});

describe('project discovery', () => {
  const settings = { 'settings.gradle': '' };
  const under = (directory: string, files: Record<string, string>) =>
    Object.fromEntries(Object.entries(files).map(([name, text]) => [`${directory}/${name}`, text]));
  const find = (root: string, cwd = '', directory?: string) => {
    const host = testHost(root, { cwd: join(root, cwd) });
    return findProject(host, new Config(host), directory);
  };

  it.each([
    ['native', {}, ''],
    ['capacitor', { 'capacitor.config.ts': 'export default {}' }, 'android'],
    [
      'capacitor',
      { 'capacitor.config.json': '{"android": {"allowMixedContent": true, "path": "mobile/droid"}}' },
      'mobile/droid',
    ],
    ['react-native', { 'package.json': '{"dependencies":{"react-native":"0.80.0"}}' }, 'android'],
    ['flutter', { 'pubspec.yaml': 'name: app\nflutter:\n  uses-material-design: true\n' }, 'android'],
    ['cordova', { 'config.xml': '<widget/>' }, 'platforms/android'],
    ['capacitor', { 'src-capacitor/capacitor.config.json': '{}' }, 'src-capacitor/android'],
    ['cordova', { 'src-cordova/config.xml': '<widget/>' }, 'src-cordova/platforms/android'],
  ] as const)('finds a %s project %#', async (kind, files, android) => {
    const root = temporaryDirectory({
      ...files,
      ...(android === '' ? settings : under(android, settings)),
      'src/deep/file.ts': '',
    });
    const gradleRoot = join(root, android);
    const expected = { kind, root, gradleRoot };
    expect(await find(root)).toEqual(expected);
    expect(await find(root, 'src/deep')).toEqual(expected);
  });

  it('recognises the framework from inside its Android directory', async () => {
    const root = temporaryDirectory({
      'capacitor.config.ts': '',
      'android/app/build.gradle': '',
      ...under('android', settings),
    });
    expect(await find(root, 'android/app')).toMatchObject({ kind: 'capacitor', root });
  });

  it('searches below, but not in dependencies, and does not guess between several', async () => {
    const root = temporaryDirectory({
      ...under('apps/one', settings),
      ...under('node_modules/library/android', settings),
    });
    expect((await find(root)).root).toBe(join(root, 'apps/one'));
    const two = temporaryDirectory({ ...under('apps/one', settings), ...under('apps/two', settings) });
    await expect(find(two)).rejects.toMatchObject({
      code: 'PROJECT_AMBIGUOUS',
      details: { projects: [{ root: join(two, 'apps/one') }, { root: join(two, 'apps/two') }] },
    });
    expect((await find(two, '', 'apps/two')).root).toBe(join(two, 'apps/two'));
  });

  it('uses the configured directory', async () => {
    const root = temporaryDirectory({
      ...under('apps/one', settings),
      ...under('apps/two', settings),
      'macaron.config.json': '{"project":{"directory":"apps/two"}}',
    });
    expect((await find(root, 'apps')).root).toBe(join(root, 'apps/two'));
  });

  it('says what to do when the Android part is missing', async () => {
    const root = temporaryDirectory({ 'capacitor.config.ts': '' });
    await expect(find(root)).rejects.toMatchObject({
      code: 'PROJECT_NOT_FOUND',
      suggestion: expect.stringContaining('npx cap add android'),
    });
  });
});
