import { type ChildProcess, spawn } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** Set MACARON_BIN to a standalone executable to test that instead of the npm build. */
const COMMAND = process.env.MACARON_BIN
  ? [process.env.MACARON_BIN]
  : [process.execPath, resolve(import.meta.dirname, '../../dist/bin.js')];
const TOOLS = join(import.meta.dirname, 'fake-tools.mjs');
const FIXTURES = resolve(import.meta.dirname, '../../../core/test/fixtures');

export const APP = 'sh.sugarcoat.macaron.fixture';
export const IMAGE = 'system-images;android-36;google_apis;x86_64';

export interface FakeDevice {
  serial: string;
  state: string;
  avd?: string;
  pid?: number;
  args?: string[];
  packages?: Record<string, { uid: number }>;
  installFailure?: string;
  screen?: 'truncated';
  recorder?: 'old' | 'slow' | 'fails' | 'incomplete' | 'picky';
  asleep?: boolean;
  rotated?: boolean;
  props?: Record<string, string>;
  /** What uiautomator prints, one after another. */
  ui?: string[];
  logcat?: 'dies';
  abis?: string;
  snapshots?: 'fail';
  transfer?: 'fails';
  touch?: 'refused';
  forward?: [string, string][];
  reverse?: [string, string][];
  bootAt?: number;
  servicesAt?: number;
}

interface State {
  devices: FakeDevice[];
  adb?: 'no-server' | 'garbage';
  /** A device with wireless debugging. Once it is paired, adb may find it by itself. */
  network?: { name: string; address: string; discovered?: boolean; device?: Partial<FakeDevice> };
  install?: 'fails' | 'incomplete';
  emulator?: {
    exit?: string;
    adbAfter?: number;
    bootAfter?: number;
    servicesAfter?: number;
    dieAfter?: number;
  };
}

export interface Result {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** stdout parsed as one JSON document. */
  json: Record<string, never> & { [key: string]: unknown };
}

export const phone = (overrides: Partial<FakeDevice> = {}): FakeDevice => ({
  serial: 'PHONE1',
  state: 'device',
  packages: { [APP]: { uid: 10130 }, 'com.other': { uid: 10131 } },
  ...overrides,
});

/** A private home directory and SDK, whose tools are all played by fake-tools.mjs. */
export class FakeSdk {
  readonly home = realpathSync(mkdtempSync(join(tmpdir(), 'macaron-cli-')));
  readonly sdk = join(this.home, 'sdk');
  readonly env: NodeJS.ProcessEnv;
  /** What starts Macaron. */
  readonly command = COMMAND;
  /** Where commands run. */
  cwd = this.home;

  constructor(state: Partial<State> = {}, options: { tools?: string[] } = {}) {
    const paths: Record<string, string> = {
      adb: 'platform-tools/adb',
      emulator: 'emulator/emulator',
      avdmanager: 'cmdline-tools/latest/bin/avdmanager',
      android: 'cmdline-tools/latest/bin/android',
      scrcpy: 'other/scrcpy',
    };
    for (const name of options.tools ?? Object.keys(paths).filter((name) => name !== 'scrcpy')) {
      const file = join(this.sdk, paths[name] ?? name);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, `#!/bin/sh\nexec '${process.execPath}' '${TOOLS}' '${this.sdk}' ${name} "$@"\n`);
      chmodSync(file, 0o755);
    }
    mkdirSync(join(this.sdk, 'cmdline-tools'), { recursive: true });
    mkdirSync(join(this.sdk, 'sdcard/Download'), { recursive: true });
    for (const name of [
      'screenshot.png',
      'screen.h264',
      'logcat.txt',
      'avdmanager-devices.txt',
      'android-sdk-list.txt',
    ])
      copyFileSync(join(FIXTURES, name), join(this.sdk, name));
    // avdmanager needs a Java installation to be found.
    mkdirSync(join(this.home, 'jdk/bin'), { recursive: true });
    writeFileSync(join(this.home, 'jdk/bin/java'), '');
    writeFileSync(join(this.home, 'jdk/release'), 'JAVA_VERSION="21.0.1"\n');
    this.write({ devices: [], ...state });
    this.env = {
      PATH: process.env.PATH,
      HOME: this.home,
      ANDROID_HOME: this.sdk,
      JAVA_HOME: join(this.home, 'jdk'),
    };
    FakeSdk.#created.push(this);
  }

  static readonly #created: FakeSdk[] = [];

  /** Ends every fake emulator and removes every directory. Call once all tests are done. */
  static async cleanUp(): Promise<void> {
    // Fake emulators end by themselves once they are no longer listed.
    for (const sdk of FakeSdk.#created) sdk.write({ devices: [] });
    await new Promise((done) => setTimeout(done, 600));
    for (const sdk of FakeSdk.#created) rmSync(sdk.home, { recursive: true, force: true });
  }

  read(): State {
    return JSON.parse(readFileSync(join(this.sdk, 'state.json'), 'utf8')) as State;
  }

  write(state: State): void {
    // In one step, as the tools may be reading it.
    const file = join(this.sdk, 'state.json');
    writeFileSync(`${file}.test`, JSON.stringify(state));
    renameSync(`${file}.test`, file);
  }

  /** Command lines of a tool, in the order they were run. */
  calls(tool: string): string[][] {
    const lines = readFileSync(join(this.sdk, 'calls.log'), 'utf8').trim().split('\n');
    return lines
      .map((line) => JSON.parse(line) as string[])
      .filter(([name]) => name === tool)
      .map(([, ...args]) => args);
  }

  /** What a finger did that was not a complete gesture from the start: `DOWN 1 2`, `MOVE 3 4`, `UP 3 4`. */
  touches(): string[] {
    const file = join(this.sdk, 'touches.log');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
  }

  /** What Gradle was asked to do. */
  gradleCalls(): { task: string; args: string[]; java?: string; serial?: string }[] {
    return readFileSync(join(this.sdk, 'gradle.log'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  }

  /** Writes files below the home directory, and returns the path of the first one. */
  files(files: Record<string, string>): string {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(join(this.home, name, '..'), { recursive: true });
      writeFileSync(join(this.home, name), content);
    }
    return join(this.home, Object.keys(files)[0] ?? '');
  }

  /** An Android project whose Gradle wrapper is played by fake-tools.mjs. */
  project(directory: string, answers: Record<string, string> = {}): string {
    const wrapper = `${directory}/gradlew`;
    this.files({
      [wrapper]: `#!/bin/sh\ncd "$(dirname "$0")" && exec '${process.execPath}' '${TOOLS}' '${this.sdk}' gradlew "$@"\n`,
      [`${directory}/settings.gradle`]: '',
      [`${directory}/gradle/wrapper/gradle-wrapper.properties`]:
        'distributionUrl=https\\://services.gradle.org/distributions/gradle-9.9.4-bin.zip\n',
      ...Object.fromEntries(
        Object.entries(answers).map(([name, content]) => [`${directory}/gradle-fake/${name}`, content]),
      ),
    });
    chmodSync(join(this.home, wrapper), 0o755);
    return join(this.home, directory);
  }

  installPackage(name: string): void {
    const directory = join(this.sdk, ...name.split(';'));
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'source.properties'), 'Pkg.Revision=1\n');
  }

  spawn(args: string[], env: NodeJS.ProcessEnv = {}): { child: ChildProcess; done: Promise<Result> } {
    const child = spawn(COMMAND[0] as string, [...COMMAND.slice(1), ...args], {
      cwd: this.cwd,
      env: { ...this.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const done = new Promise<Result>((complete, reject) => {
      child.once('error', reject);
      child.once('close', (exitCode) =>
        complete({
          exitCode,
          stdout,
          stderr,
          get json() {
            return JSON.parse(stdout);
          },
        }),
      );
    });
    return { child, done };
  }

  run(args: string[], env?: NodeJS.ProcessEnv): Promise<Result> {
    return this.spawn(args, env).done;
  }
}
