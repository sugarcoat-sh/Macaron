import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { dataDirectory } from './config.ts';
import { download, type Fetch } from './download.ts';
import { MacaronError } from './errors.ts';
import type { Host } from './host.ts';
import type { Java } from './java.ts';
import { withLock } from './lock.ts';
import type { ProcessRunner } from './process.ts';
import type { OperationOptions } from './progress.ts';
import type { AndroidSdk } from './sdk.ts';
import { isFile } from './util.ts';

/** Pinned, so that what runs is exactly what was tested. */
const VERSION = '1.18.3';
const SHA256 = 'a099cfa1543f55593bc2ed16a70a7c67fe54b1747bb7301f37fdfd6d91028e29';
const URL = `https://github.com/google/bundletool/releases/download/${VERSION}/bundletool-all-${VERSION}.jar`;

/** Reads the opening tag of a manifest printed by `bundletool dump manifest`. */
export function parseManifest(xml: string) {
  const tag = /<manifest\b[^>]*>/.exec(xml)?.[0];
  const attribute = (name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag ?? '')?.[1];
  const name = attribute('package');
  if (name === undefined) return undefined;
  const code = attribute('android:versionCode');
  return {
    package: name,
    versionCode: code === undefined ? null : Number(code),
    versionName: attribute('android:versionName') ?? null,
  };
}

/** Google's tool for App Bundles. Downloaded the first time a bundle or APK set is used. */
export class Bundletool {
  readonly #host: Host;
  readonly #java: Java;
  readonly #sdk: AndroidSdk;
  readonly #runner: ProcessRunner;
  readonly #fetch: Fetch;

  constructor(host: Host, java: Java, sdk: AndroidSdk, runner: ProcessRunner, fetcher: Fetch) {
    this.#host = host;
    this.#java = java;
    this.#sdk = sdk;
    this.#runner = runner;
    this.#fetch = fetcher;
  }

  async #jar(options: OperationOptions): Promise<string> {
    const target = join(dataDirectory(this.#host), 'tools', `bundletool-all-${VERSION}.jar`);
    if (await isFile(target)) return target;
    return withLock(
      `${target}.lock`,
      () =>
        download(
          this.#fetch,
          { url: URL, checksum: { algorithm: 'sha256', value: SHA256 }, name: `bundletool ${VERSION}` },
          target,
          'bundletool.install',
          options,
        ),
      { signal: options.signal },
    );
  }

  async #run(args: readonly string[], file: string, options: OperationOptions): Promise<string> {
    const jar = await this.#jar(options);
    const { home } = await this.#java.current();
    const java = join(home, 'bin', this.#host.platform === 'win32' ? 'java.exe' : 'java');
    const result = await this.#runner.run(java, ['-jar', jar, ...args], {
      signal: options.signal,
      env: await this.#sdk.toolEnvironment(),
    });
    if (result.exitCode === 0) return result.stdout.toString('utf8');
    const output = `${result.stderr}\n${result.stdout.toString('utf8')}`;
    const reason = /^\[BT:[\d.]+\] Error: (.*)$/m.exec(output)?.[1] ?? output.trim().split('\n')[0];
    throw new MacaronError('UNSUPPORTED_ARTIFACT', `Could not read ${basename(file)}: ${reason}`, {
      details: { file, tool: 'bundletool', exitCode: result.exitCode, output: output.trim().slice(-4000) },
    });
  }

  /** Which app a bundle is, and which version of it. */
  async identify(
    file: string,
    options: OperationOptions = {},
  ): Promise<{ package: string; versionCode: number | null; versionName: string | null }> {
    const manifest = await this.#run(['dump', 'manifest', `--bundle=${file}`], file, options);
    const identity = parseManifest(manifest);
    if (identity) return identity;
    throw new MacaronError('UNSUPPORTED_ARTIFACT', `The manifest of ${basename(file)} names no package.`, {
      details: { file },
    });
  }

  /**
   * Gets the APKs that a device needs out of an App Bundle or APK set, and passes them to `use`. They are deleted
   * afterwards. APKs made from a bundle are signed with the debug key, as those of debug builds are.
   */
  async withApksFor<T>(
    file: string,
    serial: string,
    options: OperationOptions,
    use: (apks: string[]) => Promise<T>,
  ): Promise<T> {
    const bundle = file.toLowerCase().endsWith('.aab');
    const directory = await mkdtemp(join(tmpdir(), 'macaron-'));
    try {
      const spec = join(directory, 'device.json');
      const output = join(directory, 'apks');
      let apks = file;
      const report = (message: string) =>
        options.onProgress?.({ operation: 'app.install', stage: 'preparing', message, percent: null });
      const adb = await this.#sdk.tool('adb');
      await this.#run(
        ['get-device-spec', `--adb=${adb}`, `--device-id=${serial}`, `--output=${spec}`],
        file,
        options,
      );
      if (bundle) {
        const { env, home } = this.#host;
        const keystore = join(env.ANDROID_USER_HOME ?? join(home, '.android'), 'debug.keystore');
        if (!(await isFile(keystore))) {
          throw new MacaronError(
            'UNSUPPORTED_ARTIFACT',
            'Installing an App Bundle needs a debug key, and there is none.',
            {
              suggestion:
                'Create one with "macaron key create debug". Building any app in debug mode does so too.',
              details: { keystore },
            },
          );
        }
        report(`Building APKs from ${basename(file)}`);
        apks = join(directory, 'app.apks');
        // The password of the debug key is the same everywhere, by convention, and protects nothing.
        await this.#run(
          [
            'build-apks',
            `--bundle=${file}`,
            `--output=${apks}`,
            `--device-spec=${spec}`,
            `--ks=${keystore}`,
            '--ks-pass=pass:android',
            '--ks-key-alias=androiddebugkey',
            '--key-pass=pass:android',
          ],
          file,
          options,
        );
      }
      report(`Selecting APKs from ${basename(file)}`);
      await this.#run(
        ['extract-apks', `--apks=${apks}`, `--output-dir=${output}`, `--device-spec=${spec}`],
        file,
        options,
      );
      const names = (await readdir(output)).filter((name) => name.endsWith('.apk')).sort();
      return await use(names.map((name) => join(output, name)));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
