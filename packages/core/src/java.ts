import { mkdir, mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { type Config, cacheDirectory, dataDirectory } from './config.ts';
import { download, type Fetch, fetchText } from './download.ts';
import { MacaronError } from './errors.ts';
import type { Host } from './host.ts';
import { withLock } from './lock.ts';
import type { JavaInstallation } from './models.ts';
import type { ProcessRunner } from './process.ts';
import type { OperationOptions } from './progress.ts';
import { compareVersions, isDirectory, isFile, parseProperties, readTextIfExists } from './util.ts';
import { extractZip } from './zip.ts';

/** Oldest Java that the current Android command-line tools and Android Gradle Plugin run on. */
export const MINIMUM_JAVA = 17;

/** Long-term support release that Macaron installs unless told otherwise. */
export const DEFAULT_JAVA = 21;

const ADOPTIUM = 'https://api.adoptium.net/v3/assets/latest';

/** `1.8.0_392` is Java 8, `21.0.2` is Java 21. */
export function javaMajorVersion(version: string): number | null {
  const [first, second] = version.split(/[._+-]/).map((part) => Number.parseInt(part, 10));
  const major = first === 1 ? second : first;
  return major === undefined || Number.isNaN(major) ? null : major;
}

/** Finds a program on PATH, returning its unresolved location. */
export async function findOnPath(host: Host, name: string): Promise<string | undefined> {
  const path = host.env.PATH ?? host.env.Path ?? '';
  const names = host.platform === 'win32' ? [`${name}.exe`, `${name}.bat`, `${name}.cmd`] : [name];
  for (const directory of path.split(delimiter)) {
    if (directory === '') continue;
    for (const candidate of names) {
      if (await isFile(join(directory, candidate))) return join(directory, candidate);
    }
  }
  return undefined;
}

/** Parents that hold one JDK per child directory, with the path from the child to its Java home. */
function installRoots(host: Host): { root: string; suffix: string }[] {
  const { env, home, platform } = host;
  if (platform === 'darwin') {
    return [
      { root: '/Library/Java/JavaVirtualMachines', suffix: 'Contents/Home' },
      { root: join(home, 'Library/Java/JavaVirtualMachines'), suffix: 'Contents/Home' },
      { root: join(home, '.sdkman/candidates/java'), suffix: '' },
    ];
  }
  if (platform === 'win32') {
    const programs = env.ProgramFiles ?? 'C:\\Program Files';
    return ['Java', 'Eclipse Adoptium', 'Microsoft', 'Zulu', 'Amazon Corretto']
      .map((vendor) => ({ root: join(programs, vendor), suffix: '' }))
      .concat({ root: join(home, '.jdks'), suffix: '' });
  }
  return [
    { root: '/usr/lib/jvm', suffix: '' },
    { root: join(home, '.sdkman/candidates/java'), suffix: '' },
    { root: join(home, '.jdks'), suffix: '' },
  ];
}

/** Java homes with a fixed location: Homebrew and the runtime bundled with Android Studio. */
function fixedHomes(host: Host): { path: string; source: string }[] {
  const { env, home, platform } = host;
  if (platform === 'darwin') {
    return [
      {
        path: '/Applications/Android Studio.app/Contents/jbr/Contents/Home',
        source: 'Android Studio',
      },
      { path: '/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home', source: 'Homebrew' },
      { path: '/usr/local/opt/openjdk/libexec/openjdk.jdk/Contents/Home', source: 'Homebrew' },
    ];
  }
  if (platform === 'win32') {
    const programs = env.ProgramFiles ?? 'C:\\Program Files';
    return [{ path: join(programs, 'Android', 'Android Studio', 'jbr'), source: 'Android Studio' }];
  }
  return [
    { path: '/opt/android-studio/jbr', source: 'Android Studio' },
    { path: join(home, 'android-studio/jbr'), source: 'Android Studio' },
    { path: '/snap/android-studio/current/jbr', source: 'Android Studio' },
  ];
}

/** A JDK build that can be downloaded. */
export interface JavaRelease {
  /** Such as `jdk-21.0.2+13`. */
  name: string;
  url: string;
  sha256: string;
  bytes: number;
}

/** Reads the answer of the Adoptium API. */
export function parseAdoptium(text: string): JavaRelease | undefined {
  const [entry] = JSON.parse(text) as {
    release_name?: string;
    binary?: { package?: { link?: string; checksum?: string; size?: number } };
  }[];
  const file = entry?.binary?.package;
  if (!entry?.release_name || !file?.link || !file.checksum) return undefined;
  return { name: entry.release_name, url: file.link, sha256: file.checksum, bytes: file.size ?? 0 };
}

export class Java {
  readonly #host: Host;
  readonly #config: Config;
  readonly #runner: ProcessRunner;
  readonly #fetch: Fetch;
  #installations: Promise<JavaInstallation[]> | undefined;

  constructor(host: Host, config: Config, runner: ProcessRunner, fetcher: Fetch) {
    this.#host = host;
    this.#config = config;
    this.#runner = runner;
    this.#fetch = fetcher;
  }

  /** Where Macaron keeps the JDKs it installed. */
  get directory(): string {
    return join(dataDirectory(this.#host), 'jdks');
  }

  /** Finds the newest Eclipse Temurin build of a Java version for this computer. */
  async release(major: number, options: { signal?: AbortSignal } = {}): Promise<JavaRelease> {
    const { platform, arch } = this.#host;
    const os = { linux: 'linux', darwin: 'mac', win32: 'windows' }[platform as string];
    const architecture = { x64: 'x64', arm64: 'aarch64' }[arch];
    const query = `architecture=${architecture}&image_type=jdk&os=${os}&vendor=eclipse`;
    const release =
      os && architecture
        ? parseAdoptium(
            await fetchText(this.#fetch, `${ADOPTIUM}/${major}/hotspot?${query}`, options).catch((error) => {
              // The service answers 404 for versions that do not exist.
              if (error instanceof MacaronError && /HTTP 404/.test(error.message)) return '[]';
              throw error;
            }),
          )
        : undefined;
    if (release) return release;
    throw new MacaronError('JAVA_NOT_FOUND', `There is no Temurin JDK ${major} for ${platform} on ${arch}.`, {
      suggestion: 'Try a long-term support version: 17, 21 or 25.',
      details: { major, platform, arch },
    });
  }

  /** Installs an Eclipse Temurin JDK into Macaron's own directory. Nothing else on the computer changes. */
  async install(major = DEFAULT_JAVA, options: OperationOptions = {}): Promise<JavaInstallation> {
    const { signal, onProgress } = options;
    const operation = 'java.install';
    const release = await this.release(major, { signal });
    const target = join(this.directory, `temurin-${release.name.replace(/^jdk-?/, '')}`);
    const home = this.#host.platform === 'darwin' ? join(target, 'Contents', 'Home') : target;
    const report = (stage: string, message: string, percent: number | null = null) =>
      onProgress?.({ operation, stage, message, percent });
    return withLock(
      join(this.directory, '.lock'),
      async () => {
        if (!(await isDirectory(target))) {
          const archive = join(
            cacheDirectory(this.#host),
            new URL(release.url).pathname.split('/').at(-1) ?? 'jdk',
          );
          await download(
            this.#fetch,
            {
              url: release.url,
              checksum: { algorithm: 'sha256', value: release.sha256 },
              name: `Temurin ${release.name}`,
            },
            archive,
            operation,
            options,
          );
          await mkdir(this.directory, { recursive: true });
          const staging = await mkdtemp(join(this.directory, '.unpacking-'));
          try {
            report('extracting', `Unpacking Temurin ${release.name}`);
            if (archive.endsWith('.zip')) {
              await extractZip(archive, staging, {
                signal,
                onProgress: (percent) => report('extracting', `Unpacking Temurin ${release.name}`, percent),
              });
            } else {
              const result = await this.#runner.run('tar', ['-xzf', archive, '-C', staging], { signal });
              if (result.exitCode !== 0) {
                throw new MacaronError('TOOL_FAILED', `Could not unpack ${archive}: ${result.stderr.trim()}`);
              }
            }
            // The archive holds one directory, named after the release.
            const [root, ...others] = await readdir(staging);
            if (root === undefined || others.length > 0) {
              throw new MacaronError('DOWNLOAD_FAILED', `${archive} does not have the expected contents.`);
            }
            await rename(join(staging, root), target);
          } finally {
            await rm(staging, { recursive: true, force: true });
          }
          await rm(archive, { force: true });
        }
        this.#installations = undefined;
        const installation = (await this.list()).find((entry) => entry.home === home);
        const installed = installation ?? (await this.inspect(await realpath(home), this.directory));
        if (installed) return (await this.list()).find((entry) => entry.home === installed.home) ?? installed;
        throw new MacaronError('JAVA_NOT_FOUND', `The JDK installed at ${target} is not usable.`);
      },
      { signal, onWait: () => report('waiting', 'Waiting for another installation to finish') },
    );
  }

  /** Forgets what was found, so that the next call looks again. */
  refresh(): void {
    this.#installations = undefined;
  }

  /** Every Java installation found, best candidate first and marked `selected`. */
  async list(): Promise<JavaInstallation[]> {
    this.#installations ??= this.#discover();
    return this.#installations;
  }

  /** The installation used to run Android tools. */
  async current(): Promise<JavaInstallation> {
    const selected = (await this.list()).find((installation) => installation.selected);
    if (selected) return selected;
    throw new MacaronError('JAVA_NOT_FOUND', 'No Java installation was found.', {
      suggestion:
        'Install one with "macaron java install", or choose your own with "macaron java use <path>".',
    });
  }

  /** Path of a program of the Java in use. */
  async tool(name: 'java' | 'keytool' | 'jarsigner'): Promise<string> {
    const { home } = await this.current();
    const path = join(home, 'bin', this.#host.platform === 'win32' ? `${name}.exe` : name);
    if (await isFile(path)) return path;
    throw new MacaronError(
      'TOOL_NOT_FOUND',
      `The Java at ${home} has no ${name}. It is not a complete JDK.`,
      {
        suggestion: 'Install one with "macaron java install --use".',
        details: { tool: name, home },
      },
    );
  }

  /** Reads one Java home, or returns undefined if there is no Java there. */
  async inspect(home: string, source = 'path'): Promise<JavaInstallation | undefined> {
    const executable = this.#host.platform === 'win32' ? 'java.exe' : 'java';
    if (!(await isFile(join(home, 'bin', executable)))) return undefined;
    // Every JDK ships a release file, so versions can be read without starting a JVM for each one.
    const release = parseProperties((await readTextIfExists(join(home, 'release'))) ?? '');
    const unquote = (value: string | undefined) => value?.replace(/^"|"$/g, '') || null;
    const version = unquote(release.get('JAVA_VERSION'));
    return {
      home,
      version,
      major: version === null ? null : javaMajorVersion(version),
      vendor: unquote(release.get('IMPLEMENTOR')),
      source,
      selected: false,
    };
  }

  async #discover(): Promise<JavaInstallation[]> {
    const candidates: { path: string; source: string }[] = [];
    const configured = await this.#config.candidates('java.home');
    for (const entry of configured) candidates.push({ path: entry.value, source: entry.origin });
    const onPath = await findOnPath(this.#host, 'java');
    if (onPath) {
      const home = dirname(dirname(await realpath(onPath).catch(() => onPath)));
      // macOS comes with a /usr/bin/java that only runs an installation from the places below, or says there is none.
      if (this.#host.platform !== 'darwin' || home !== '/usr')
        candidates.push({ path: home, source: 'PATH' });
    }
    candidates.push(...fixedHomes(this.#host));
    const own = { root: this.directory, suffix: this.#host.platform === 'darwin' ? 'Contents/Home' : '' };
    for (const { root, suffix } of [own, ...installRoots(this.#host)]) {
      const children = await readdir(root).catch(() => []);
      for (const child of children.sort((a, b) => compareVersions(b, a))) {
        candidates.push({ path: join(root, child, suffix), source: root });
      }
    }

    const seen = new Set<string>();
    const found: JavaInstallation[] = [];
    for (const { path, source } of candidates) {
      const resolved = await realpath(path).catch(() => undefined);
      if (resolved === undefined || seen.has(resolved)) continue;
      seen.add(resolved);
      const installation = await this.inspect(resolved, source);
      if (installation) found.push(installation);
    }

    // An explicit choice always wins. Otherwise prefer the first one new enough to be useful.
    const explicit = configured[0] && (await realpath(configured[0].value).catch(() => undefined));
    const selected =
      found.find((installation) => installation.home === explicit) ??
      found.find((installation) => (installation.major ?? 0) >= MINIMUM_JAVA) ??
      found[0];
    if (selected) selected.selected = true;
    return found;
  }
}
