import { mkdir, readdir } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import type { Device, DeviceContext } from './device.ts';
import { MacaronError } from './errors.ts';
import type { ApkInfo, AppInfo, AppLaunch, AppPermission, AppSummary } from './models.ts';
import type { OperationOptions } from './progress.ts';
import { isDirectory, isFile, toNumber } from './util.ts';

const PACKAGE_NAME = /^[A-Za-z][\w]*(\.[A-Za-z][\w]*)*$/;

export function assertPackageName(name: string): void {
  if (PACKAGE_NAME.test(name)) return;
  throw new MacaronError('INVALID_ARGUMENT', `"${name}" is not a valid package name.`, {
    suggestion: 'Package names look like com.example.app. List them with "macaron app list".',
  });
}

/** Parses `pm list packages -U --show-versioncode`. */
export function parsePackageList(
  output: string,
): { package: string; versionCode: number | null; uid: number | null }[] {
  return output.split(/\r?\n/).flatMap((line) => {
    const match = /^package:(\S+)(.*)$/.exec(line.trim());
    if (!match?.[1]) return [];
    const rest = match[2] ?? '';
    return [
      {
        package: match[1],
        versionCode: toNumber(/versionCode:(\d+)/.exec(rest)?.[1]),
        // Apps installed for several users list one uid per user. The first is the primary user.
        uid: toNumber(/uid:(\d+)/.exec(rest)?.[1]),
      },
    ];
  });
}

/** Parses the block for one app out of `dumpsys package <name>`. */
export function parsePackageDump(name: string, output: string) {
  const start = output.indexOf(`  Package [${name}]`, Math.max(output.indexOf('\nPackages:'), 0));
  if (start === -1) return undefined;
  const lines = output.slice(start).split(/\r?\n/);
  const end = lines.findIndex((line, index) => index > 0 && (/^\S/.test(line) || /^ {2}\S/.test(line)));
  const block = (end === -1 ? lines : lines.slice(0, end)).join('\n');
  const field = (pattern: RegExp) => pattern.exec(block)?.[1]?.trim() || null;

  const granted = new Map<string, AppPermission>();
  const requested = /^ {4}requested permissions:\n((?: {6}.*\n?)*)/m.exec(block)?.[1] ?? '';
  for (const [, permission] of requested.matchAll(/^ {6}([\w.]+)/gm)) {
    if (permission) granted.set(permission, { name: permission, granted: false, runtime: false });
  }
  const sections = [...block.matchAll(/^( +)(install|runtime) permissions:\n((?:\1 +.*\n?)*)/gm)];
  const seenRuntime = new Set<string>();
  for (const [, , kind, body] of sections) {
    for (const [, permission, value] of (body ?? '').matchAll(/^\s+([\w.]+): granted=(true|false)/gm)) {
      if (!permission) continue;
      // Runtime permissions are repeated for each Android user. The primary user comes first.
      if (kind === 'runtime' && seenRuntime.has(permission)) continue;
      if (kind === 'runtime') seenRuntime.add(permission);
      granted.set(permission, { name: permission, granted: value === 'true', runtime: kind === 'runtime' });
    }
  }
  return {
    versionName: field(/versionName=(.*)/),
    versionCode: toNumber(field(/versionCode=(\d+)/) ?? undefined),
    minSdk: toNumber(field(/minSdk=(\d+)/) ?? undefined),
    targetSdk: toNumber(field(/targetSdk=(\d+)/) ?? undefined),
    uid: toNumber(field(/(?:userId|appId)=(\d+)/) ?? undefined),
    debuggable: /\b(?:pkgFlags|flags)=\[[^\]]*\bDEBUGGABLE\b/.test(block),
    system: /\b(?:pkgFlags|flags)=\[[^\]]*\bSYSTEM\b/.test(block),
    installedAt: field(/firstInstallTime=(.*)/),
    updatedAt: field(/lastUpdateTime=(.*)/),
    // Android prints null when there is none.
    installer: field(/installerPackageName=(?!null\s)(\S+)/),
    permissions: [...granted.values()],
  };
}

/** Parses `aapt2 dump badging`. */
export function parseBadging(output: string): ApkInfo | undefined {
  const line = /^package: (.*)$/m.exec(output)?.[1];
  const name = line && /\bname='([^']*)'/.exec(line)?.[1];
  if (!line || !name) return undefined;
  const value = (pattern: RegExp, text = output) => pattern.exec(text)?.[1] || null;
  return {
    package: name,
    label: value(/^application-label:'(.*)'$/m) ?? value(/^application: label='([^']*)'/m),
    versionName: value(/versionName='([^']*)'/, line),
    versionCode: toNumber(value(/versionCode='([^']*)'/, line) ?? undefined),
    minSdk: toNumber(value(/^(?:minSdkVersion|sdkVersion):'(\d+)'/m) ?? undefined),
    targetSdk: toNumber(value(/^targetSdkVersion:'(\d+)'/m) ?? undefined),
    launchActivity: value(/^launchable-activity: name='([^']*)'/m),
  };
}

/** Parses `am start -W`, which reports most failures in its output rather than its exit code. */
export function parseLaunch(output: string): {
  error?: string;
  launchState: string | null;
  totalTimeMs: number | null;
} {
  const error = /^(?:Error:|Error type \d+|java\.lang\.\w+(?:Exception|Error):?)\s*(.*)$/m.exec(output);
  const detail = /^Error: (.*)$/m.exec(output)?.[1] ?? error?.[0];
  return {
    ...(error ? { error: detail ?? 'Unknown error' } : {}),
    launchState: /^LaunchState: ([A-Z]+)/m.exec(output)?.[1] ?? null,
    totalTimeMs: toNumber(/^TotalTime: (\d+)/m.exec(output)?.[1]),
  };
}

const INSTALL_ADVICE: Record<string, string> = {
  INSTALL_FAILED_UPDATE_INCOMPATIBLE:
    'The installed copy was signed with a different key. Uninstall it first with "macaron app uninstall", which deletes its data.',
  INSTALL_FAILED_VERSION_DOWNGRADE:
    'A newer version is installed. Pass --allow-downgrade (debuggable apps only) or uninstall it first.',
  INSTALL_FAILED_TEST_ONLY:
    'The APK is marked testOnly, as builds run from Android Studio are. Pass --allow-test.',
  INSTALL_FAILED_INSUFFICIENT_STORAGE: 'Free some space on the device.',
  INSTALL_FAILED_NO_MATCHING_ABIS: "The APK has native code, but none for this device's CPU architecture.",
  INSTALL_FAILED_OLDER_SDK: 'The device runs an Android version older than the minSdkVersion of the app.',
  INSTALL_FAILED_MISSING_SPLIT:
    'The app is split into several APKs. Pass all of them, or the directory they are in.',
  INSTALL_PARSE_FAILED_NO_CERTIFICATES:
    'The APK is not signed. For testing, sign it with: macaron sign <file> --key debug',
  INSTALL_FAILED_USER_RESTRICTED: 'Allow installation over USB in the developer options of the device.',
};

/** Extracts `INSTALL_FAILED_X: explanation` from `adb install` output. */
export function parseInstallFailure(
  output: string,
): { reason: string; explanation: string | null } | undefined {
  const match = /\[?((?:INSTALL|DELETE)_[A-Z_]+)(?::\s*([^\]\r\n]*))?/.exec(output);
  return match?.[1] ? { reason: match[1], explanation: match[2]?.trim() || null } : undefined;
}

const INSTALLABLE = new Set(['.apk', '.aab', '.apks']);

export interface InstallOptions extends OperationOptions {
  /** Grant all runtime permissions the app requests. */
  grantPermissions?: boolean;
  allowDowngrade?: boolean;
  allowTest?: boolean;
}

export interface InstallResult {
  files: string[];
  /** Null when no build-tools are installed to read the APK with. */
  app: ApkInfo | null;
}

export class Apps {
  readonly #device: Device;
  readonly #context: DeviceContext;

  constructor(device: Device, context: DeviceContext) {
    this.#device = device;
    this.#context = context;
  }

  #shell(command: string | readonly string[], signal?: AbortSignal, allowFailure = false): Promise<string> {
    return this.#context.adb.shell(this.#device.id, command, { signal, allowFailure });
  }

  /** Installed apps. System apps are left out unless `system` is set. */
  async list(options: { system?: boolean; signal?: AbortSignal } = {}): Promise<AppSummary[]> {
    await this.#device.assertReady(options.signal);
    const [all, thirdParty] = await Promise.all([
      this.#shell('pm list packages -U --show-versioncode', options.signal),
      this.#shell('pm list packages -3', options.signal),
    ]);
    const user = new Set(parsePackageList(thirdParty).map((entry) => entry.package));
    return parsePackageList(all)
      .map((entry) => ({ ...entry, system: !user.has(entry.package) }))
      .filter((entry) => options.system || !entry.system)
      .sort((a, b) => a.package.localeCompare(b.package));
  }

  async isInstalled(name: string, signal?: AbortSignal): Promise<boolean> {
    assertPackageName(name);
    return (await this.#shell(['pm', 'path', name], signal, true)).startsWith('package:');
  }

  async #assertInstalled(name: string, signal?: AbortSignal): Promise<void> {
    await this.#device.assertReady(signal);
    if (await this.isInstalled(name, signal)) return;
    throw new MacaronError('APP_NOT_FOUND', `${name} is not installed on ${this.#device.name}.`, {
      suggestion: 'Run "macaron app list" to see installed apps, adding --system to include system apps.',
      details: { package: name, device: this.#device.id },
    });
  }

  async info(name: string, options: { signal?: AbortSignal } = {}): Promise<AppInfo> {
    const { signal } = options;
    await this.#assertInstalled(name, signal);
    const [dump, paths, processes, launchActivity] = await Promise.all([
      this.#shell(['dumpsys', 'package', name], signal),
      this.#shell(['pm', 'path', name], signal),
      this.processes(name, { signal }),
      this.launchActivity(name, { signal }),
    ]);
    const parsed = parsePackageDump(name, dump);
    if (!parsed) {
      throw new MacaronError('APP_OPERATION_FAILED', `Android returned no details for ${name}.`, {
        details: { package: name },
      });
    }
    const apkPaths = paths.split('\n').flatMap((line) => /^package:(.+)$/.exec(line.trim())?.[1] ?? []);
    return { package: name, ...parsed, launchActivity, apkPaths, processes };
  }

  /** Running processes of an app, including secondary ones such as `com.example.app:sync`. */
  async processes(
    name: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ pid: number; name: string }[]> {
    assertPackageName(name);
    const output = await this.#shell('ps -A -o PID,NAME', options.signal);
    return output.split('\n').flatMap((line) => {
      const match = /^\s*(\d+)\s+(\S+)\s*$/.exec(line);
      if (!match?.[2] || (match[2] !== name && !match[2].startsWith(`${name}:`))) return [];
      return [{ pid: Number(match[1]), name: match[2] }];
    });
  }

  /** The activity the launcher would open, as `package/class`, or null if the app has none. */
  async launchActivity(name: string, options: { signal?: AbortSignal } = {}): Promise<string | null> {
    assertPackageName(name);
    const output = await this.#shell(
      `cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${name}`,
      options.signal,
      true,
    );
    const component = output.trim().split('\n').at(-1)?.trim() ?? '';
    return /^[\w.]+\/[\w.$]+$/.test(component) && component.startsWith(`${name}/`) ? component : null;
  }

  /** Reads package details from an APK file. Returns null when no build-tools are installed. */
  async #inspectApk(file: string, signal?: AbortSignal): Promise<ApkInfo | null> {
    if (!(await this.#context.sdk.findTool('aapt2'))) return null;
    const result = await this.#context.sdk.run('aapt2', ['dump', 'badging', file], {
      signal,
      timeout: 60_000,
    });
    return parseBadging(result.stdout.toString('utf8')) ?? null;
  }

  /** Expands a directory of split APKs and checks that every file can be installed. */
  async #resolveApks(inputs: readonly string[]): Promise<string[]> {
    const files: string[] = [];
    for (const input of inputs) {
      const path = resolve(this.#context.host.cwd, input);
      if (await isDirectory(path)) {
        const apks = (await readdir(path)).filter((name) => name.endsWith('.apk')).sort();
        if (apks.length === 0) throw new MacaronError('FILE_NOT_FOUND', `There are no APK files in ${path}.`);
        files.push(...apks.map((name) => join(path, name)));
        continue;
      }
      if (!(await isFile(path))) {
        throw new MacaronError('FILE_NOT_FOUND', `${path} does not exist.`, { details: { path } });
      }
      const extension = extname(path).toLowerCase();
      if (!INSTALLABLE.has(extension)) {
        throw new MacaronError('UNSUPPORTED_ARTIFACT', `${basename(path)} cannot be installed.`, {
          suggestion: 'Pass an .apk, .aab or .apks file, several split APKs, or a directory of split APKs.',
          details: { path, extension },
        });
      }
      files.push(path);
    }
    if (files.length > 1 && files.some((file) => extname(file).toLowerCase() !== '.apk')) {
      throw new MacaronError('INVALID_ARGUMENT', 'App Bundles and APK sets are installed one at a time.');
    }
    return files;
  }

  /**
   * Installs an APK, the split APKs of one app, an App Bundle or an APK set. An existing copy is updated and
   * keeps its data. APKs made from an App Bundle are signed with the debug key.
   */
  async install(input: string | readonly string[], options: InstallOptions = {}): Promise<InstallResult> {
    const files = await this.#resolveApks(typeof input === 'string' ? [input] : input);
    const [first] = files;
    if (first === undefined) throw new MacaronError('MISSING_ARGUMENT', 'No APK was given.');
    await this.#device.assertReady(options.signal);
    if (extname(first).toLowerCase() === '.apk') return this.#installApks(files, options);
    const { bundletool } = this.#context;
    const { app } = await bundletool.withApksFor(first, this.#device.id, options, (apks) =>
      this.#installApks(apks, options),
    );
    return { files: [first], app };
  }

  async #installApks(files: readonly string[], options: InstallOptions): Promise<InstallResult> {
    const { signal } = options;
    const base = files.find((file) => /^base[.-]/.test(basename(file))) ?? (files[0] as string);
    const app = await this.#inspectApk(base, signal);
    options.onProgress?.({
      operation: 'app.install',
      stage: 'installing',
      message: `Installing ${app?.label ?? app?.package ?? basename(base)}`,
      percent: null,
    });
    const flags = ['-r'];
    if (options.grantPermissions) flags.push('-g');
    if (options.allowDowngrade) flags.push('-d');
    if (options.allowTest) flags.push('-t');
    const command = files.length === 1 ? 'install' : 'install-multiple';
    const result = await this.#context.adb.run([command, ...flags, ...files], {
      serial: this.#device.id,
      signal,
      timeout: 10 * 60_000,
      allowFailure: true,
    });
    const output = `${result.stdout.toString('utf8')}\n${result.stderr}`;
    if (result.exitCode !== 0 || !/^Success/m.test(output)) {
      const failure = parseInstallFailure(output);
      const reason = failure?.explanation ?? failure?.reason ?? (output.trim() || 'unknown reason');
      throw new MacaronError('APP_INSTALL_FAILED', `Could not install ${basename(base)}: ${reason}`, {
        suggestion: failure && INSTALL_ADVICE[failure.reason],
        details: { reason: failure?.reason ?? null, files, output: output.trim() },
      });
    }
    return { files: [...files], app };
  }

  /** Removes an app. Its data is deleted too, unless `keepData` is set. */
  async uninstall(name: string, options: { keepData?: boolean; signal?: AbortSignal } = {}): Promise<void> {
    await this.#assertInstalled(name, options.signal);
    const flags = options.keepData ? ['-k'] : [];
    const result = await this.#context.adb.run(['uninstall', ...flags, name], {
      serial: this.#device.id,
      signal: options.signal,
      allowFailure: true,
    });
    const output = `${result.stdout.toString('utf8')}\n${result.stderr}`;
    if (/^Success/m.test(output)) return;
    const failure = parseInstallFailure(output);
    throw new MacaronError(
      'APP_UNINSTALL_FAILED',
      `Could not uninstall ${name}: ${failure?.reason ?? output.trim()}`,
      {
        suggestion:
          failure?.reason === 'DELETE_FAILED_INTERNAL_ERROR'
            ? 'System apps and device administrators cannot be uninstalled.'
            : undefined,
        details: { package: name, reason: failure?.reason ?? null, output: output.trim() },
      },
    );
  }

  async launch(name: string, options: { activity?: string; signal?: AbortSignal } = {}): Promise<AppLaunch> {
    const { signal } = options;
    await this.#assertInstalled(name, signal);
    if (options.activity && !/^(?:[\w.]+\/)?[\w.$]+$/.test(options.activity)) {
      throw new MacaronError('INVALID_ARGUMENT', `"${options.activity}" is not a valid activity name.`);
    }
    const activity = options.activity
      ? options.activity.includes('/')
        ? options.activity
        : `${name}/${options.activity}`
      : await this.launchActivity(name, { signal });
    if (!activity) {
      throw new MacaronError('APP_LAUNCH_FAILED', `${name} has no launcher activity.`, {
        suggestion: 'It may be a service or a library. Name an activity to start with --activity.',
        details: { package: name },
      });
    }
    // The flags are those the launcher uses, so an app already running comes to the front instead of
    // stacking a second copy of its first screen.
    const output = await this.#shell(
      [
        'am',
        'start',
        '-W',
        '-a',
        'android.intent.action.MAIN',
        '-c',
        'android.intent.category.LAUNCHER',
      ].concat(['-f', '0x10200000', '-n', activity]),
      signal,
      true,
    );
    const result = parseLaunch(output);
    if (result.error !== undefined) {
      throw new MacaronError('APP_LAUNCH_FAILED', `Could not launch ${activity}: ${result.error}`, {
        details: { package: name, activity, output: output.trim() },
      });
    }
    const running = await this.processes(name, { signal });
    return {
      package: name,
      activity,
      pid: running.find((entry) => entry.name === name)?.pid ?? running[0]?.pid ?? null,
      launchState: result.launchState,
      totalTimeMs: result.totalTimeMs,
    };
  }

  /** Stops every process of the app. Its data is kept. */
  async stop(name: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    await this.#assertInstalled(name, options.signal);
    await this.#shell(['am', 'force-stop', name], options.signal);
  }

  async restart(name: string, options: { signal?: AbortSignal } = {}): Promise<AppLaunch> {
    await this.stop(name, options);
    return this.launch(name, options);
  }

  /** Deletes all data of the app and resets its permissions, as if it had just been installed. */
  async clear(name: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    await this.#assertInstalled(name, options.signal);
    const output = await this.#shell(['pm', 'clear', name], options.signal, true);
    if (output.trim() === 'Success') return;
    throw new MacaronError('APP_OPERATION_FAILED', `Android refused to clear the data of ${name}.`, {
      details: { package: name, output: output.trim() },
    });
  }

  async permissions(name: string, options: { signal?: AbortSignal } = {}): Promise<AppPermission[]> {
    await this.#assertInstalled(name, options.signal);
    return (
      parsePackageDump(name, await this.#shell(['dumpsys', 'package', name], options.signal))?.permissions ??
      []
    );
  }

  async grant(name: string, permission: string, options: { signal?: AbortSignal } = {}): Promise<string> {
    return this.#changePermission('grant', name, permission, options.signal);
  }

  /** Android stops the app when one of its permissions is revoked. */
  async revoke(name: string, permission: string, options: { signal?: AbortSignal } = {}): Promise<string> {
    return this.#changePermission('revoke', name, permission, options.signal);
  }

  async #changePermission(
    action: 'grant' | 'revoke',
    name: string,
    permission: string,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!/^[\w.]+$/.test(permission)) {
      throw new MacaronError('INVALID_ARGUMENT', `"${permission}" is not a valid permission name.`);
    }
    // "CAMERA" is short for "android.permission.CAMERA".
    const full = permission.includes('.') ? permission : `android.permission.${permission.toUpperCase()}`;
    await this.#assertInstalled(name, signal);
    const result = await this.#context.adb.run(['shell', 'pm', action, name, full], {
      serial: this.#device.id,
      signal,
      allowFailure: true,
    });
    const output = `${result.stdout.toString('utf8')}\n${result.stderr}`.trim();
    if (result.exitCode === 0 && !/Exception|Error/.test(output)) return full;
    const reason = /(?:Exception|Error): (.*)/.exec(output)?.[1] ?? output;
    throw new MacaronError('APP_OPERATION_FAILED', `Could not ${action} ${full}: ${reason}`, {
      suggestion:
        'Only runtime permissions declared by the app can be changed. See "macaron app permissions".',
      details: { package: name, permission: full },
    });
  }

  /** Copies the installed APK, and any split APKs, to a directory. Returns the files written. */
  async extract(name: string, directory: string, options: { signal?: AbortSignal } = {}): Promise<string[]> {
    const { signal } = options;
    await this.#assertInstalled(name, signal);
    const output = await this.#shell(['pm', 'path', name], signal);
    const sources = output.split('\n').flatMap((line) => /^package:(.+)$/.exec(line.trim())?.[1] ?? []);
    const target = resolve(this.#context.host.cwd, directory);
    await mkdir(target, { recursive: true });
    const files: string[] = [];
    for (const source of sources) {
      const file = sources.length === 1 ? `${name}.apk` : (source.split('/').at(-1) ?? `${name}.apk`);
      const destination = join(target, file);
      await this.#context.adb.run(['pull', source, destination], {
        serial: this.#device.id,
        signal,
        timeout: 10 * 60_000,
      });
      files.push(destination);
    }
    return files;
  }
}
