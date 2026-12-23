import { access, constants, mkdir, mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { type Config, cacheDirectory } from './config.ts';
import { download, type Fetch, fetchText } from './download.ts';
import { MacaronError } from './errors.ts';
import type { Host } from './host.ts';
import { findOnPath, type Java } from './java.ts';
import { withLock } from './lock.ts';
import type { AvailablePackage, PackageUpdate, SdkInfo, SdkPackage } from './models.ts';
import type { ProcessRunner, RunOptions, RunResult } from './process.ts';
import type { OperationOptions } from './progress.ts';
import { compareVersions, isDirectory, isFile, parseProperties, readTextIfExists } from './util.ts';
import { extractZip } from './zip.ts';

export const SDK_TERMS_URL = 'https://developer.android.com/studio/terms';

export const SDK_TOOLS = [
  'adb',
  'fastboot',
  'emulator',
  'sdkmanager',
  'avdmanager',
  'android',
  'aapt2',
  'zipalign',
  'apksigner',
] as const;
export type SdkTool = (typeof SDK_TOOLS)[number];

/** SDK package that provides each tool, for error suggestions. */
const TOOL_PACKAGE: Record<SdkTool, string> = {
  adb: 'platform-tools',
  fastboot: 'platform-tools',
  emulator: 'emulator',
  sdkmanager: 'cmdline-tools;latest',
  avdmanager: 'cmdline-tools;latest',
  android: 'cmdline-tools;latest',
  aapt2: 'build-tools;36.0.0',
  zipalign: 'build-tools;36.0.0',
  apksigner: 'build-tools;36.0.0',
};

const REPOSITORY = 'https://dl.google.com/android/repository/';
const REPOSITORY_INDEX = `${REPOSITORY}repository2-3.xml`;
export const COMMAND_LINE_TOOLS = 'cmdline-tools;latest';

export interface CommandLineTools {
  version: string;
  url: string;
  sha1: string;
  bytes: number;
}

/** Finds the command-line tools for a host in Google's repository index. */
export function parseRepositoryIndex(
  xml: string,
  host: Pick<Host, 'platform' | 'arch'>,
): CommandLineTools | undefined {
  const start = xml.indexOf(`<remotePackage path="${COMMAND_LINE_TOOLS}">`);
  if (start === -1) return undefined;
  const block = xml.slice(start, xml.indexOf('</remotePackage>', start));
  const tag = (name: string, text: string) => new RegExp(`<${name}[^>]*>([^<]*)</${name}>`).exec(text)?.[1];
  const os = { linux: 'linux', darwin: 'macosx', win32: 'windows' }[host.platform as string];
  const arch = host.arch === 'arm64' ? 'aarch64' : 'x64';
  const archive = (block.match(/<archive>[\s\S]*?<\/archive>/g) ?? []).find((text) => {
    const wanted = tag('host-arch', text);
    return tag('host-os', text) === os && (wanted === undefined || wanted === arch);
  });
  const url = archive && tag('url', archive);
  const sha1 = archive && tag('checksum', archive);
  if (!url || !sha1 || !/^[\w.-]+\.zip$/.test(url)) return undefined;
  return {
    version: `${tag('major', block)}.${tag('minor', block) ?? 0}`,
    url: `${REPOSITORY}${url}`,
    sha1,
    bytes: Number(tag('size', archive)) || 0,
  };
}

/** Parses `android sdk list --all`. Paths are written with slashes there. */
export function parsePackageListing(output: string): AvailablePackage[] {
  const available = output.split(/^Available packages:/m)[1] ?? '';
  const installed = output.split(/^Available packages:/m)[0] ?? '';
  const rows = (text: string) =>
    [...text.matchAll(/^ {2}(\S+) +(\S+)(?: +-> +(\S+))? +(\S.*?) *\r?$/gm)].map(
      ([, path = '', version = '', , description = '']) => ({
        path: path.replaceAll('/', ';'),
        version,
        description,
      }),
    );
  const present = new Map(rows(installed).map((row) => [row.path, row.version]));
  return rows(available).map((row) => ({ ...row, installed: present.get(row.path) ?? null }));
}

/** Parses `sdkmanager --list` of command-line tools older than 24: tables with columns split by bars. */
export function parseLegacyPackageListing(output: string): AvailablePackage[] {
  const section = (title: string) => {
    const lines = output.split(/\r?\n/);
    const start = lines.findIndex((line) => line.trim().toLowerCase() === `${title}:`);
    if (start === -1) return [];
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((line) => /^\S.*:$/.test(line));
    return rest
      .slice(0, end === -1 ? undefined : end)
      .map((line) => line.split('|').map((cell) => cell.trim()))
      .filter((cells) => cells.length >= 3 && !/^(?:Path|ID|-+)$/.test(cells[0] ?? ''));
  };
  const present = new Map(section('installed packages').map(([path = '', version = '']) => [path, version]));
  return section('available packages').map(([path = '', version = '', description = '']) => ({
    path,
    version,
    description,
    installed: present.get(path) ?? null,
  }));
}

function standardLocations(host: Host): string[] {
  const { env, home, platform } = host;
  if (platform === 'darwin') {
    return [
      join(home, 'Library/Android/sdk'),
      '/opt/homebrew/share/android-commandlinetools',
      '/usr/local/share/android-commandlinetools',
    ];
  }
  if (platform === 'win32') {
    return [join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'Android', 'Sdk')];
  }
  return [join(home, 'Android/Sdk'), '/opt/android-sdk', '/usr/lib/android-sdk'];
}

/** A directory counts as an SDK when it holds at least one component Macaron knows. */
async function looksLikeSdk(path: string): Promise<boolean> {
  const checks = ['platform-tools', 'cmdline-tools', 'emulator', 'platforms', 'build-tools'];
  return (await Promise.all(checks.map((name) => isDirectory(join(path, name))))).includes(true);
}

async function newestFirst(directory: string): Promise<string[]> {
  const names = await readdir(directory).catch(() => []);
  return names.sort((a, b) => compareVersions(b, a));
}

/** `[====   ] 42% Downloading…` as printed by sdkmanager and the Android CLI. */
export function parseSdkProgress(line: string): { message: string; percent: number } | undefined {
  const match = /^(.*?)\s*\[[=# ]*\]\s*(\d{1,3})%\s*(.*)$/.exec(line.trim());
  if (!match) return undefined;
  const text = (match[1] || match[3] || '').trim();
  // Addresses are long, and cut off at the start: "...google.com/android/repository/emulator-linux.zip".
  const file = /(?:https?:|\.\.\.)\S*\/([^/\s]+)$/.exec(text)?.[1];
  const message = file ? `Downloading ${file}` : text;
  return { message, percent: Math.min(Number(match[2]), 100) };
}

/** Answers the licence questions of the old sdkmanager. Only used once the user has agreed. */
const AGREE = 'y\n'.repeat(20);

export interface InstallPackagesOptions extends OperationOptions {
  /** Must be true, and only when the user has agreed to the Android SDK licences. */
  acceptLicenses?: boolean;
}

export class AndroidSdk {
  readonly #host: Host;
  readonly #config: Config;
  readonly #java: Java;
  readonly #runner: ProcessRunner;
  readonly #fetch: Fetch;
  #location: Promise<{ path: string; source: string } | undefined> | undefined;
  readonly #tools = new Map<SdkTool, Promise<string | undefined>>();

  constructor(host: Host, config: Config, java: Java, runner: ProcessRunner, fetcher: Fetch) {
    this.#host = host;
    this.#config = config;
    this.#java = java;
    this.#runner = runner;
    this.#fetch = fetcher;
  }

  /** Finds the SDK, or returns undefined if there is none. */
  async locate(): Promise<{ path: string; source: string } | undefined> {
    this.#location ??= this.#locate();
    return this.#location;
  }

  async #locate(): Promise<{ path: string; source: string } | undefined> {
    for (const entry of await this.#config.candidates('sdk.path')) {
      if (await looksLikeSdk(entry.value)) return { path: entry.value, source: entry.origin };
      // Quietly using a different SDK from the one asked for would be confusing. A stale environment
      // variable is common enough that discovery continues, and `doctor` reports it.
      if (entry.source !== 'environment') {
        throw new MacaronError('SDK_NOT_FOUND', `There is no Android SDK at ${entry.value}.`, {
          suggestion: `This path is set by ${entry.origin}. Correct it with "macaron config set sdk.path <path>".`,
          details: { path: entry.value, origin: entry.origin },
        });
      }
    }
    const localProperties = await this.#localProperties();
    if (localProperties && (await looksLikeSdk(localProperties.path))) return localProperties;
    for (const path of standardLocations(this.#host)) {
      if (await looksLikeSdk(path)) return { path, source: 'standard location' };
    }
    const adb = await findOnPath(this.#host, 'adb');
    if (adb) {
      const directory = dirname(await realpath(adb).catch(() => adb));
      if (directory.endsWith('platform-tools')) return { path: dirname(directory), source: 'adb on PATH' };
    }
    return undefined;
  }

  /** `sdk.dir` from the Gradle project in, or above, the current directory. */
  async #localProperties(): Promise<{ path: string; source: string } | undefined> {
    for (let directory = this.#host.cwd; ; directory = dirname(directory)) {
      for (const file of [
        join(directory, 'local.properties'),
        join(directory, 'android', 'local.properties'),
      ]) {
        const value = parseProperties((await readTextIfExists(file)) ?? '').get('sdk.dir');
        // Java properties escape colons and backslashes: C\:\\Users\\me.
        if (value) return { path: value.replace(/\\(.)/g, '$1'), source: file };
      }
      if (dirname(directory) === directory) return undefined;
    }
  }

  async path(): Promise<string> {
    const location = await this.locate();
    if (location) return location.path;
    throw new MacaronError('SDK_NOT_FOUND', 'No Android SDK was found.', {
      suggestion:
        'Install one with "macaron setup". If you have one already, set ANDROID_HOME or run "macaron config set sdk.path <path>".',
    });
  }

  /** Path of an executable, from the SDK first and PATH second. Undefined if it is not installed. */
  async findTool(tool: SdkTool): Promise<string | undefined> {
    let result = this.#tools.get(tool);
    if (!result) {
      result = this.#findTool(tool);
      this.#tools.set(tool, result);
    }
    return result;
  }

  async #findTool(tool: SdkTool): Promise<string | undefined> {
    const windows = this.#host.platform === 'win32';
    const executable = windows ? `${tool}.exe` : tool;
    const script = windows ? `${tool}.bat` : tool;
    const sdk = await this.locate();
    const candidates: string[] = [];
    if (sdk) {
      if (tool === 'adb' || tool === 'fastboot')
        candidates.push(join(sdk.path, 'platform-tools', executable));
      else if (tool === 'emulator') candidates.push(join(sdk.path, 'emulator', executable));
      else if (tool === 'aapt2' || tool === 'zipalign' || tool === 'apksigner') {
        for (const version of await newestFirst(join(sdk.path, 'build-tools'))) {
          candidates.push(join(sdk.path, 'build-tools', version, tool === 'apksigner' ? script : executable));
        }
      } else {
        const file = tool === 'android' ? executable : script;
        const root = join(sdk.path, 'cmdline-tools');
        for (const version of ['latest', ...(await newestFirst(root))])
          candidates.push(join(root, version, 'bin', file));
      }
    }
    for (const candidate of candidates) if (await isFile(candidate)) return candidate;
    return findOnPath(this.#host, tool);
  }

  async tool(tool: SdkTool): Promise<string> {
    const path = await this.findTool(tool);
    if (path) return path;
    await this.path();
    const name = TOOL_PACKAGE[tool];
    const manager = await this.#packageManager();
    throw new MacaronError('TOOL_NOT_FOUND', `${tool} is not installed.`, {
      suggestion:
        name.startsWith('cmdline-tools') || !manager
          ? 'Install it with "macaron setup".'
          : `Install it with: macaron sdk install "${name}"`,
      details: { tool, package: name },
    });
  }

  async info(): Promise<SdkInfo> {
    const path = await this.path();
    const location = await this.locate();
    const tools = await Promise.all(
      SDK_TOOLS.map(async (tool) => [tool, (await this.findTool(tool)) ?? null] as const),
    );
    return { path, source: location?.source ?? 'unknown', tools: Object.fromEntries(tools) };
  }

  /** Installed packages, read from disk so that neither Java nor network access is needed. */
  async packages(): Promise<SdkPackage[]> {
    return this.packagesIn(await this.path());
  }

  /** Packages installed in a directory, which need not be the SDK in use, or exist. */
  async packagesIn(root: string): Promise<SdkPackage[]> {
    const layout: [directory: string, depth: number][] = [
      ['build-tools', 1],
      ['cmake', 1],
      ['cmdline-tools', 1],
      ['emulator', 0],
      ['ndk', 1],
      ['platform-tools', 0],
      ['platforms', 1],
      ['sources', 1],
      ['system-images', 3],
    ];
    const found = await Promise.all(
      layout.map(([directory, depth]) => this.#readPackages(root, [directory], depth)),
    );
    return found.flat();
  }

  async #readPackages(root: string, parts: string[], depth: number): Promise<SdkPackage[]> {
    const location = join(root, ...parts);
    if (depth > 0) {
      const children = (await readdir(location).catch(() => [])).sort(compareVersions);
      const nested = children.map((child) => this.#readPackages(root, [...parts, child], depth - 1));
      return (await Promise.all(nested)).flat();
    }
    const text = await readTextIfExists(join(location, 'source.properties'));
    if (text === undefined) return [];
    const properties = parseProperties(text);
    return [
      {
        path: parts.join(';'),
        version: properties.get('Pkg.Revision') ?? null,
        description: properties.get('Pkg.Desc') ?? null,
        location,
      },
    ];
  }

  async #packageManager(): Promise<{ file: string; kind: 'android' | 'sdkmanager' } | undefined> {
    const android = await this.findTool('android');
    if (android) return { file: android, kind: 'android' };
    const sdkmanager = await this.findTool('sdkmanager');
    return sdkmanager ? { file: sdkmanager, kind: 'sdkmanager' } : undefined;
  }

  async #manager(): Promise<{ file: string; kind: 'android' | 'sdkmanager' }> {
    const manager = await this.#packageManager();
    if (!manager) await this.tool('sdkmanager');
    if (!manager) throw new MacaronError('TOOL_NOT_FOUND', 'No SDK package manager is installed.');
    return manager;
  }

  /** Throws unless the user has agreed to the Android SDK licences. */
  assertConsent(accepted: boolean | undefined): void {
    if (accepted) return;
    throw new MacaronError(
      'LICENSES_NOT_ACCEPTED',
      'Installing SDK packages requires accepting the Android SDK licence agreement.',
      {
        suggestion: `Read ${SDK_TERMS_URL}, then pass --accept-licenses.`,
        details: { url: SDK_TERMS_URL },
      },
    );
  }

  /** Lets one Macaron process at a time change the SDK. */
  async #exclusive<T>(
    root: string,
    operation: string,
    options: OperationOptions,
    action: () => Promise<T>,
  ): Promise<T> {
    // Report a missing right to write before downloading anything.
    const writable = await access(root, constants.W_OK).then(
      () => true,
      () => false,
    );
    if (!writable) {
      throw new MacaronError('PERMISSION_DENIED', `This user may not change the Android SDK at ${root}.`, {
        suggestion: 'Use an SDK in your home directory: macaron setup --sdk-path <path>',
        details: { path: root },
      });
    }
    return withLock(join(root, '.macaron.lock'), action, {
      signal: options.signal,
      onWait: () =>
        options.onProgress?.({
          operation,
          stage: 'waiting',
          message: 'Waiting for another installation to finish',
          percent: null,
        }),
    });
  }

  /** Runs the package manager. `android` and `sdkmanager` take the same job in different words. */
  async #manage(
    args: { android: readonly string[]; sdkmanager: readonly string[] },
    operation: string,
    options: OperationOptions & { input?: string } = {},
  ): Promise<{ exitCode: number; output: string; kind: 'android' | 'sdkmanager' }> {
    const manager = await this.#manager();
    const root = await this.path();
    let pending = '';
    const onOutput = (chunk: string) => {
      const lines = (pending + chunk).split(/[\r\n]+/);
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const progress = parseSdkProgress(line);
        if (progress) options.onProgress?.({ operation, stage: 'installing', ...progress });
      }
    };
    const legacy = manager.kind === 'sdkmanager';
    const result = await this.#runner.run(
      manager.file,
      legacy
        ? [`--sdk_root=${root}`, ...args.sdkmanager]
        : // The Android CLI reports usage to Google unless told not to.
          ['--no-metrics', `--sdk=${root}`, 'sdk', ...args.android],
      {
        env: await this.toolEnvironment({ java: legacy }),
        signal: options.signal,
        input: options.input,
        onOutput,
      },
    );
    return {
      exitCode: result.exitCode,
      output: `${result.stdout.toString('utf8')}\n${result.stderr}`,
      kind: manager.kind,
    };
  }

  #failure(message: string, result: { exitCode: number; output: string }): MacaronError {
    const output = result.output
      .split(/[\r\n]+/)
      .filter((line) => line.trim() !== '' && !parseSdkProgress(line))
      .slice(-10);
    return new MacaronError('SDK_INSTALL_FAILED', message, {
      suggestion: 'Check the package path and your network connection.',
      details: { exitCode: result.exitCode, output },
    });
  }

  #assertPackageNames(packages: readonly string[]): string[] {
    for (const name of packages) {
      if (/^[A-Za-z0-9][\w.;/-]*$/.test(name)) continue;
      throw new MacaronError('INVALID_ARGUMENT', `"${name}" is not a valid SDK package path.`, {
        suggestion: 'Package paths look like "platforms;android-36" or "emulator".',
      });
    }
    return packages.map((name) => name.replaceAll('/', ';'));
  }

  /** Forgets where the SDK and its tools are, so that the next call looks again. */
  refresh(): void {
    this.#location = undefined;
    this.#tools.clear();
  }

  /** Uses the SDK in a directory from now on, whatever the configuration says. */
  use(path: string, source: string): void {
    this.#location = Promise.resolve({ path, source });
    this.#tools.clear();
  }

  /** Where `macaron setup` puts an SDK: the configured place, or the one Android Studio uses. */
  async defaultPath(): Promise<string> {
    const configured = await this.#config.get('sdk.path');
    return configured?.value ?? (standardLocations(this.#host)[0] as string);
  }

  /** Looks up the current command-line tools for this computer, without installing them. */
  async commandLineTools(options: { signal?: AbortSignal } = {}): Promise<CommandLineTools> {
    const tools = parseRepositoryIndex(await fetchText(this.#fetch, REPOSITORY_INDEX, options), this.#host);
    if (tools) return tools;
    throw new MacaronError(
      'SDK_PACKAGE_NOT_FOUND',
      `Google offers no command-line tools for ${this.#host.platform} on ${this.#host.arch}.`,
    );
  }

  /**
   * Installs Google's command-line tools, which install everything else, creating the SDK directory if needed.
   */
  async installCommandLineTools(root: string, options: InstallPackagesOptions = {}): Promise<SdkPackage> {
    this.assertConsent(options.acceptLicenses);
    const { signal, onProgress } = options;
    const operation = 'sdk.install';
    const tools = await this.commandLineTools({ signal });
    await mkdir(root, { recursive: true }).catch((error: NodeJS.ErrnoException) => {
      throw new MacaronError('PERMISSION_DENIED', `Could not create ${root}: ${error.message}`, {
        suggestion: 'Choose another place: macaron setup --sdk-path <path>',
        details: { path: root },
      });
    });
    await this.#exclusive(root, operation, options, async () => {
      const target = join(root, 'cmdline-tools', 'latest');
      if (await isFile(join(target, 'source.properties'))) return;
      const archive = join(cacheDirectory(this.#host), tools.url.slice(REPOSITORY.length));
      const name = `Android command-line tools ${tools.version}`;
      await download(
        this.#fetch,
        { url: tools.url, checksum: { algorithm: 'sha1', value: tools.sha1 }, name },
        archive,
        operation,
        options,
      );
      await mkdir(dirname(target), { recursive: true });
      const staging = await mkdtemp(join(dirname(target), '.unpacking-'));
      try {
        await extractZip(archive, staging, {
          signal,
          onProgress: (percent) =>
            onProgress?.({ operation, stage: 'extracting', message: `Unpacking ${name}`, percent }),
        });
        // Without source.properties it is the remains of a failed installation.
        await rm(target, { recursive: true, force: true });
        await rename(join(staging, 'cmdline-tools'), target);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
      await rm(archive, { force: true });
    });
    this.use(root, 'setup');
    const installed = (await this.packages()).find((entry) => entry.path === COMMAND_LINE_TOOLS);
    if (installed) return installed;
    throw new MacaronError('SDK_INSTALL_FAILED', `The command-line tools in ${root} are incomplete.`);
  }

  /** Every package Google offers for this computer. */
  async available(options: { signal?: AbortSignal } = {}): Promise<AvailablePackage[]> {
    const result = await this.#manage(
      { android: ['list', '--all'], sdkmanager: ['--list'] },
      'sdk.search',
      options,
    );
    const packages =
      result.kind === 'android'
        ? parsePackageListing(result.output)
        : parseLegacyPackageListing(result.output);
    if (packages.length === 0) throw this.#failure('Could not read the list of SDK packages.', result);
    // The version on disk is more reliable: Google's tool calls some packages "unknown".
    const installed = new Map((await this.packages()).map((entry) => [entry.path, entry.version]));
    return packages.map((entry) => ({ ...entry, installed: installed.get(entry.path) ?? null }));
  }

  /** Installed packages that have a newer version. */
  async updates(options: { signal?: AbortSignal } = {}): Promise<PackageUpdate[]> {
    return (await this.available(options))
      .filter((entry) => entry.installed !== null && compareVersions(entry.version, entry.installed) > 0)
      .map((entry) => ({ path: entry.path, from: entry.installed, to: entry.version }));
  }

  /**
   * Installs packages with Google's own package manager.
   *
   * Since command-line tools 24, `sdkmanager` forwards to the Android CLI, which treats installing as
   * agreeing to the licences. Consent therefore has to be established here, before it is started.
   */
  async install(packages: readonly string[], options: InstallPackagesOptions = {}): Promise<SdkPackage[]> {
    const wanted = this.#assertPackageNames(packages);
    const root = await this.path();
    this.assertConsent(options.acceptLicenses);
    await this.#manager();
    return this.#exclusive(root, 'sdk.install', options, async () => {
      const result = await this.#manage(
        {
          android: ['install', ...wanted.map((name) => name.replaceAll(';', '/'))],
          sdkmanager: ['--install', ...wanted],
        },
        'sdk.install',
        { ...options, input: AGREE },
      );
      return this.#assertInstalled(wanted, result);
    });
  }

  async #assertInstalled(
    wanted: readonly string[],
    result: { exitCode: number; output: string },
  ): Promise<SdkPackage[]> {
    this.#tools.clear();
    const installed = await this.packages();
    const present = wanted.map((name) => installed.find((entry) => entry.path === name));
    const missing = wanted.filter((_, index) => present[index] === undefined);
    if (result.exitCode === 0 && missing.length === 0) return present.filter((entry) => entry !== undefined);
    throw this.#failure(`Could not install ${(missing.length ? missing : wanted).join(', ')}.`, result);
  }

  /** Updates the given packages, or all that have a newer version. Returns what changed. */
  async update(packages: readonly string[], options: InstallPackagesOptions = {}): Promise<PackageUpdate[]> {
    const wanted = this.#assertPackageNames(packages);
    const installed = await this.packages();
    const absent = wanted.filter((name) => !installed.some((entry) => entry.path === name));
    if (absent.length > 0) {
      throw new MacaronError('SDK_PACKAGE_NOT_FOUND', `${absent.join(', ')} is not installed.`, {
        suggestion: 'See "macaron sdk list" for installed packages.',
        details: { packages: absent },
      });
    }
    const updates = (await this.updates(options)).filter(
      (entry) => wanted.length === 0 || wanted.includes(entry.path),
    );
    if (updates.length === 0) return [];
    this.assertConsent(options.acceptLicenses);
    return this.#exclusive(await this.path(), 'sdk.update', options, async () => {
      for (const { path } of updates) {
        const result = await this.#manage(
          { android: ['update', path.replaceAll(';', '/')], sdkmanager: ['--install', path] },
          'sdk.update',
          { ...options, input: AGREE },
        );
        await this.#assertInstalled([path], result);
      }
      return updates;
    });
  }

  /** Removes installed packages. */
  async uninstall(packages: readonly string[], options: OperationOptions = {}): Promise<SdkPackage[]> {
    const wanted = this.#assertPackageNames(packages);
    const root = await this.path();
    const installed = await this.packages();
    const found = wanted.map((name) => {
      const entry = installed.find((candidate) => candidate.path === name);
      if (entry) return entry;
      throw new MacaronError('SDK_PACKAGE_NOT_FOUND', `${name} is not installed.`, {
        suggestion: 'See "macaron sdk list" for installed packages.',
        details: { package: name },
      });
    });
    if (wanted.includes(COMMAND_LINE_TOOLS)) {
      throw new MacaronError('INVALID_ARGUMENT', `${COMMAND_LINE_TOOLS} cannot remove itself.`, {
        suggestion: `Delete ${join(root, 'cmdline-tools', 'latest')} if you no longer need it.`,
      });
    }
    await this.#manager();
    return this.#exclusive(root, 'sdk.uninstall', options, async () => {
      for (const { path } of found) {
        options.onProgress?.({
          operation: 'sdk.uninstall',
          stage: 'removing',
          message: `Removing ${path}`,
          percent: null,
        });
        const result = await this.#manage(
          { android: ['remove', path.replaceAll(';', '/')], sdkmanager: ['--uninstall', path] },
          'sdk.uninstall',
          options,
        );
        if (result.exitCode !== 0 || (await this.packages()).some((entry) => entry.path === path)) {
          throw this.#failure(`Could not remove ${path}.`, result);
        }
      }
      this.#tools.clear();
      return found;
    });
  }

  /** Environment that makes Google's tools agree with Macaron on which SDK and Java to use. */
  async toolEnvironment(options: { java?: boolean } = {}): Promise<NodeJS.ProcessEnv> {
    const env: NodeJS.ProcessEnv = { ...this.#host.env };
    const location = await this.locate();
    if (location) {
      env.ANDROID_HOME = location.path;
      env.ANDROID_SDK_ROOT = location.path;
    }
    if (options.java) env.JAVA_HOME = (await this.#java.current()).home;
    return env;
  }

  async run(tool: SdkTool, args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
    const java = tool === 'avdmanager' || tool === 'sdkmanager';
    const env = options.env ?? (await this.toolEnvironment({ java }));
    return this.#runner.run(await this.tool(tool), args, { ...options, env });
  }

  /** Runs a tool attached to the current terminal and returns its exit code. */
  async attach(
    tool: SdkTool,
    args: readonly string[],
    options: { signal?: AbortSignal } = {},
  ): Promise<number> {
    const java = tool === 'avdmanager' || tool === 'sdkmanager';
    const env = await this.toolEnvironment({ java });
    return this.#runner.attach(await this.tool(tool), args, { ...options, env });
  }
}
