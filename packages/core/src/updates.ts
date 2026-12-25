import { mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { z } from 'zod';
import { type Config, cacheDirectory, stateDirectory } from './config.ts';
import { download, type Fetch, fetchText } from './download.ts';
import { MacaronError } from './errors.ts';
import type { Host } from './host.ts';
import type { Installation } from './models.ts';
import type { ProcessRunner } from './process.ts';
import type { OperationOptions } from './progress.ts';
import { compareVersions, isFile, readTextIfExists, writeFileAtomic } from './util.ts';
import { extractZip } from './zip.ts';

const RELEASES = 'https://github.com/sugarcoat-sh/Macaron/releases';
const NPM_PACKAGE = '@sugarcoat.sh/macaron';
const DAY_MS = 86_400_000;
/** Replacing itself takes seconds, and npm may have a lot to do. */
const NPM_TIMEOUT_MS = 5 * 60_000;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const checkSchema = z.object({
  checkedAt: z.number(),
  latest: z.string().regex(VERSION).optional(),
  toldAt: z.number().optional(),
});
type Check = z.infer<typeof checkSchema>;

/** Whether `version` is newer than `current`. A version such as 0.2.0-beta.1 comes before 0.2.0. */
export function isNewer(version: string, current: string): boolean {
  const split = (text: string) => {
    const at = text.indexOf('-');
    return at === -1 ? [text, undefined] : [text.slice(0, at), text.slice(at + 1)];
  };
  const [release = '', preview] = split(version);
  const [currentRelease = '', currentPreview] = split(current);
  const difference = compareVersions(release, currentRelease);
  if (difference !== 0) return difference > 0;
  if (preview === undefined || currentPreview === undefined) {
    return preview === undefined && currentPreview !== undefined;
  }
  return compareVersions(preview, currentPreview) > 0;
}

/** The program that is running. */
export interface Program {
  version: string;
  /** The executable that contains everything, or the script that Node.js runs. */
  file: string;
  standalone: boolean;
}

/** Newer versions of the command line tool itself. */
export class Updates {
  readonly #host: Host;
  readonly #config: Config;
  readonly #runner: ProcessRunner;
  readonly #fetch: Fetch;

  constructor(host: Host, config: Config, runner: ProcessRunner, fetcher: Fetch) {
    this.#host = host;
    this.#config = config;
    this.#runner = runner;
    this.#fetch = fetcher;
  }

  /** The releases on GitHub. Tests have their own. */
  get #releases(): string {
    return this.#host.env.MACARON_RELEASES_URL ?? RELEASES;
  }

  /** How a program was installed, which decides how it is updated. */
  async installation(program: Program): Promise<Installation> {
    const file = await realpath(program.file).catch(() => program.file);
    const { platform } = this.#host;
    if (!program.standalone) {
      const inPackage = file.includes(`${sep}node_modules${sep}${NPM_PACKAGE.replace('/', sep)}${sep}`);
      return { kind: inPackage ? 'npm' : 'source', file };
    }
    if (file.includes(`${sep}Cellar${sep}`)) return { kind: 'homebrew', file };
    // The desktop application comes with one of its own.
    const application = join(dirname(file), platform === 'win32' ? 'macaron-desktop.exe' : 'macaron-desktop');
    return { kind: (await isFile(application)) ? 'application' : 'standalone', file };
  }

  /** The newest version. npm gets it some minutes after GitHub does. */
  async latest(
    installation: Pick<Installation, 'kind'>,
    options: { signal?: AbortSignal } = {},
  ): Promise<string> {
    let version: string | undefined;
    if (installation.kind === 'npm') {
      const text = await fetchText(this.#fetch, `https://registry.npmjs.org/${NPM_PACKAGE}/latest`, options);
      version = (JSON.parse(text) as { version?: string }).version;
    } else {
      // This redirects to the page of the newest release. Unlike the API, it has no limit that a shared address runs into.
      const url = `${this.#releases}/latest`;
      const timeout = AbortSignal.timeout(30_000);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      const response = await this.#fetch(url, { method: 'HEAD', redirect: 'manual', signal }).catch(
        (error) => {
          options.signal?.throwIfAborted();
          throw new MacaronError('DOWNLOAD_FAILED', 'Could not ask GitHub for the newest version.', {
            suggestion: 'Check your network connection. Behind a proxy, set HTTPS_PROXY.',
            details: { url },
            cause: error,
          });
        },
      );
      version = /\/tag\/v([^/]+)$/.exec(response.headers.get('location') ?? '')?.[1];
    }
    if (version !== undefined && VERSION.test(version)) return version;
    throw new MacaronError('DOWNLOAD_FAILED', 'Could not find out which version is the newest.', {
      suggestion: `See ${RELEASES}`,
    });
  }

  /** What to do about a copy that something else keeps up to date. */
  #elsewhere(kind: Installation['kind']): MacaronError {
    const [message, suggestion] = {
      homebrew: ['Homebrew installed this macaron.', 'Run "brew upgrade macaron".'],
      application: [
        'This macaron is part of the desktop application.',
        `Update that, from its settings or from ${RELEASES}/latest`,
      ],
      npm: [
        'This macaron was not installed with "npm install --global".',
        `Update the package ${NPM_PACKAGE} with what installed it.`,
      ],
      source: ['This macaron runs from its source code.', 'Update that instead.'],
      standalone: ['There is no build for this system.', `See ${RELEASES}`],
    }[kind] as [string, string];
    return new MacaronError('UPDATE_NOT_POSSIBLE', message, { suggestion, details: { installation: kind } });
  }

  /** Replaces an installed program with another version of it. */
  async install(installation: Installation, version: string, options: OperationOptions = {}): Promise<void> {
    if (installation.kind === 'standalone') await this.#replace(installation.file, version, options);
    else if (installation.kind === 'npm') await this.#installWithNpm(installation.file, version, options);
    else throw this.#elsewhere(installation.kind);
  }

  async #installWithNpm(file: string, version: string, options: OperationOptions): Promise<void> {
    const { signal, onProgress } = options;
    const npm = this.#host.platform === 'win32' ? 'npm.cmd' : 'npm';
    const root = await this.#runner.run(npm, ['root', '--global'], { signal, timeout: NPM_TIMEOUT_MS });
    const directory = root.stdout.toString().trim();
    // Other package managers have a place of their own. A second copy would only be confusing.
    const own = await realpath(directory).catch(() => directory);
    if (root.exitCode !== 0 || !file.startsWith(own + sep)) throw this.#elsewhere('npm');
    onProgress?.({
      operation: 'update',
      stage: 'installing',
      message: `Installing ${NPM_PACKAGE}@${version}`,
      percent: null,
    });
    const arguments_ = ['install', '--global', '--no-fund', '--no-audit', `${NPM_PACKAGE}@${version}`];
    const result = await this.#runner.run(npm, arguments_, { signal, timeout: NPM_TIMEOUT_MS });
    if (result.exitCode !== 0) {
      throw new MacaronError('TOOL_FAILED', `npm could not install version ${version}.`, {
        suggestion: `Run "npm ${arguments_.join(' ')}" to see why.`,
        details: { exitCode: result.exitCode, stderr: result.stderr.slice(-4000) },
      });
    }
  }

  async #replace(file: string, version: string, options: OperationOptions): Promise<void> {
    const { platform, arch } = this.#host;
    const { signal, onProgress } = options;
    const system = { linux: 'linux', darwin: 'macos', win32: 'windows' }[platform as string];
    if (!system) throw this.#elsewhere('standalone');
    const windows = platform === 'win32';
    const name = `macaron-${system}-${arch}.${windows ? 'zip' : 'tar.gz'}`;
    const url = `${this.#releases}/download/v${version}`;

    // Next to the program, as moving something into place in one step only works within a file system.
    const staging = await mkdtemp(join(dirname(file), '.macaron-update-')).catch((error) => {
      throw new MacaronError('FILE_WRITE_FAILED', `Not allowed to change ${dirname(file)}.`, {
        suggestion: 'Update it as the user who installed it.',
        details: { path: file },
        cause: error,
      });
    });
    const archive = join(cacheDirectory(this.#host), 'updates', version, name);
    try {
      const sums = await fetchText(this.#fetch, `${url}/SHA256SUMS`, { signal });
      const checksum = sums
        .split('\n')
        .map((line) => line.trim().split(/\s+\*?/))
        .find(([, listed]) => listed === name)?.[0];
      if (!checksum) throw this.#elsewhere('standalone');
      await download(
        this.#fetch,
        {
          url: `${url}/${name}`,
          checksum: { algorithm: 'sha256', value: checksum },
          name: `macaron ${version}`,
        },
        archive,
        'update',
        options,
      );
      onProgress?.({ operation: 'update', stage: 'installing', message: 'Replacing macaron', percent: null });
      const program = windows ? 'macaron.exe' : 'macaron';
      if (windows) await extractZip(archive, staging, { signal });
      else {
        const result = await this.#runner.run('tar', ['-xzf', archive, '-C', staging, program], { signal });
        if (result.exitCode !== 0) {
          throw new MacaronError('TOOL_FAILED', `Could not unpack ${name}.`, {
            details: { stderr: result.stderr },
          });
        }
      }
      const updated = join(staging, program);
      const check = await this.#runner.run(updated, ['--version'], { signal, timeout: 60_000 });
      if (check.exitCode !== 0 || check.stdout.toString().trim() !== version) {
        throw new MacaronError('TOOL_FAILED', `macaron ${version} does not run on this system.`, {
          suggestion: 'Nothing was changed.',
          details: { exitCode: check.exitCode, stderr: check.stderr.slice(-4000) },
        });
      }
      signal?.throwIfAborted();
      await this.#swap(updated, file, windows);
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      await rm(dirname(archive), { recursive: true, force: true }).catch(() => {});
    }
  }

  async #swap(updated: string, file: string, windows: boolean): Promise<void> {
    if (!windows) return rename(updated, file);
    // Windows does not replace a program that is running, but lets it be moved. The next update deletes it.
    const old = join(dirname(file), `${basename(file, '.exe')}.old.exe`);
    await rm(old, { force: true });
    await rename(file, old);
    try {
      await rename(updated, file);
    } catch (error) {
      await rename(old, file);
      throw error;
    }
  }

  get #checkFile(): string {
    return join(stateDirectory(this.#host), 'update-check.json');
  }

  async #lastCheck(): Promise<Check> {
    try {
      return checkSchema.parse(JSON.parse((await readTextIfExists(this.#checkFile)) ?? ''));
    } catch {
      return { checkedAt: 0 };
    }
  }

  /** Whether the user wants to hear about new versions without asking. */
  async wanted(): Promise<boolean> {
    return !['false', '0'].includes((await this.#config.get('updates.check'))?.value ?? '');
  }

  /**
   * What to tell about, once a day: a newer version, as far as was known the last time someone looked. Does not use the
   * network, so that no command has to wait for it. `due` says that it is time to look again, with `refresh`, and only once.
   */
  async news(program: Program): Promise<{ version?: string; due: boolean }> {
    const check = await this.#lastCheck();
    const now = Date.now();
    // Clocks are set back at times.
    const longAgo = (time = 0) => now - time > DAY_MS || time > now;
    const due = longAgo(check.checkedAt);
    const newer = check.latest !== undefined && isNewer(check.latest, program.version);
    const version = newer && longAgo(check.toldAt) ? check.latest : undefined;
    if (due || version) {
      await this.#save({
        ...check,
        checkedAt: due ? now : check.checkedAt,
        toldAt: version ? now : check.toldAt,
      });
    }
    return { version, due };
  }

  /** Finds out which version is the newest, for `news`. */
  async refresh(program: Program): Promise<void> {
    const latest = await this.latest(await this.installation(program));
    await this.#save({ ...(await this.#lastCheck()), checkedAt: Date.now(), latest });
  }

  async #save(check: Check): Promise<void> {
    await writeFileAtomic(this.#checkFile, JSON.stringify(check));
  }
}
