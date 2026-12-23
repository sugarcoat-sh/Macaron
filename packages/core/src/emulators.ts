import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { basename, dirname, join } from 'node:path';
import type { Adb } from './adb.ts';
import { type Config, stateDirectory } from './config.ts';
import { type Device, readAvdName } from './device.ts';
import type { Devices } from './devices.ts';
import { MacaronError } from './errors.ts';
import { type Host, hostAbi } from './host.ts';
import { lockOwner } from './lock.ts';
import type { DeviceProfile, EmulatorSummary, SdkPackage, Snapshot } from './models.ts';
import type { DetachedProcess, ProcessRunner } from './process.ts';
import type { OperationOptions } from './progress.ts';
import { waitForBoot } from './readiness.ts';
import type { AndroidSdk } from './sdk.ts';
import { chooseSystemImage } from './system-images.ts';
import {
  isDirectory,
  parseProperties,
  readTextIfExists,
  sleep,
  toNumber,
  updateProperties,
  writeFileAtomic,
} from './util.ts';

const EMULATOR_NAME = /^[A-Za-z0-9._-]+$/;

const LOCK_FILE = 'hardware-qemu.ini.lock';

/** Loading usually takes a second or two. */
/** How long a new emulator may take to show up in ADB. With software emulation, the first start is slow. */
const APPEAR_MS = 60_000;
const APPEAR_UNACCELERATED_MS = 240_000;
const SNAPSHOT_LOAD_MS = 20_000;

const FIRST_PORT = 5554;
const LAST_PORT = 5682;

/** Where the emulator looks for virtual devices, in the order documented by Google. */
export function avdDirectories(host: Host): string[] {
  const { env, home } = host;
  return [
    env.ANDROID_AVD_HOME,
    env.ANDROID_EMULATOR_HOME && join(env.ANDROID_EMULATOR_HOME, 'avd'),
    env.ANDROID_USER_HOME && join(env.ANDROID_USER_HOME, 'avd'),
    env.ANDROID_SDK_HOME && join(env.ANDROID_SDK_HOME, '.android', 'avd'),
    join(home, '.android', 'avd'),
  ].filter((path): path is string => Boolean(path));
}

/** Sizes in AVD files are written as `2G`, `512 MB`, `1536` (megabytes) or a plain number of bytes. */
export function parseSizeMb(text: string | undefined): number | null {
  const match = /^(\d+)\s*([KMGT]?)B?$/i.exec(text?.trim() ?? '');
  if (!match?.[1]) return null;
  const value = Number(match[1]);
  switch (match[2]?.toUpperCase()) {
    case 'K':
      return Math.round(value / 1024);
    case 'M':
      return value;
    case 'G':
      return value * 1024;
    case 'T':
      return value * 1024 * 1024;
    default:
      return value > 1024 * 1024 ? Math.round(value / (1024 * 1024)) : value;
  }
}

function servicesOf(tag: string | undefined): EmulatorSummary['services'] {
  if (tag === undefined || tag === 'default') return 'none';
  if (/^google_apis_playstore/.test(tag)) return 'google-play';
  return /^google_apis/.test(tag) ? 'google-apis' : 'other';
}

/** Reads the `config.ini` of a virtual device. */
export function parseAvdConfig(
  text: string,
): Omit<EmulatorSummary, 'name' | 'running' | 'deviceId' | 'systemImageInstalled' | 'path'> {
  const config = parseProperties(text);
  const image =
    config
      .get('image.sysdir.1')
      ?.split(/[\\/]+/)
      .filter(Boolean)
      .join(';') ?? null;
  const width = toNumber(config.get('hw.lcd.width'));
  const height = toNumber(config.get('hw.lcd.height'));
  const api = /android-(\d+)/.exec(image ?? config.get('target') ?? '');
  return {
    displayName: config.get('avd.ini.displayname') ?? '',
    apiLevel: toNumber(api?.[1]),
    abi: config.get('abi.type') ?? null,
    services: servicesOf(config.get('tag.id')),
    profile: config.get('hw.device.name') ?? null,
    systemImage: image,
    ramMb: parseSizeMb(config.get('hw.ramSize')),
    cpuCores: toNumber(config.get('hw.cpu.ncore')),
    storageMb: parseSizeMb(config.get('disk.dataPartition.size')),
    screen:
      width === null || height === null
        ? null
        : { width, height, density: toNumber(config.get('hw.lcd.density')) },
  };
}

/** Parses `avdmanager list device`. */
export function parseDeviceProfiles(output: string): DeviceProfile[] {
  return [...output.matchAll(/^id: \d+ or "([^"]+)"\r?\n((?:\s+\S.*\r?\n?)*)/gm)].map(
    ([, id = '', body = '']) => {
      const field = (name: string) => new RegExp(`^\\s+${name}\\s*: (.*)$`, 'm').exec(body)?.[1]?.trim();
      return { id, name: field('Name') ?? id, manufacturer: field('OEM') ?? '', tag: field('Tag') ?? null };
    },
  );
}

/** Picks out why the emulator gave up from everything it printed. */
export function explainEmulatorExit(log: string): { message: string; suggestion?: string } {
  if (/requires hardware acceleration|CPU acceleration status/.test(log)) {
    const status = /CPU acceleration status: (.*)/.exec(log)?.[1];
    return {
      message: `Hardware acceleration is not available${status ? `: ${status}` : '.'}`,
      suggestion:
        'Enable virtualisation (https://developer.android.com/studio/run/emulator-acceleration), or pass --acceleration off to use very slow software emulation.',
    };
  }
  if (/multiple emulators with the same AVD/.test(log)) {
    return { message: 'This emulator is already running, but is not visible to the current ADB server.' };
  }
  if (/could not connect to display|no Qt platform plugin/i.test(log)) {
    return { message: 'There is no display to open a window on.', suggestion: 'Pass --headless.' };
  }
  if (/Broken AVD system path|Cannot find AVD system path|system image .*not found/i.test(log)) {
    return { message: 'The system image of this emulator is missing or incomplete.' };
  }
  const line = log.split(/\r?\n/).findLast((entry) => /^(FATAL|ERROR|PANIC)\b/.test(entry));
  return { message: line?.replace(/^\w+[\s|:]*/, '').trim() || 'The emulator exited unexpectedly.' };
}

/** What the output of an emulator says about loading a snapshot, or undefined while that is still open. */
export function snapshotResult(log: string, snapshot: string): 'loaded' | 'failed' | undefined {
  if (log.includes(`Failed to load snapshot '${snapshot}'`)) return 'failed';
  return log.includes(`Successfully loaded snapshot '${snapshot}'`) ? 'loaded' : undefined;
}

/**
 * Looks without claiming the port, even for a moment: an emulator that wants it just then would run without it. Windows
 * is the exception, as it keeps ports for itself that nothing answers on.
 */
async function portIsFree(port: number, platform: NodeJS.Platform): Promise<boolean> {
  return new Promise((resolve) => {
    if (platform === 'win32') {
      const server = createServer();
      server.once('error', () => resolve(false));
      server.listen({ port, host: '127.0.0.1', exclusive: true }, () => server.close(() => resolve(true)));
      return;
    }
    const socket = connect({ port, host: '127.0.0.1' });
    socket.once('error', () => resolve(true));
    socket.once('connect', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

export interface StartEmulatorOptions extends OperationOptions {
  /** Return only once Android is ready for use. Otherwise return as soon as ADB can see the emulator. */
  wait?: boolean;
  /** Boot timeout in milliseconds. Defaults to five minutes. */
  timeout?: number;
  headless?: boolean;
  /** Ignore saved state and boot from scratch. */
  coldBoot?: boolean;
  /** Boot from this saved snapshot. */
  snapshot?: string;
  /** `off` uses software emulation, which works without virtualisation but is very slow. */
  acceleration?: 'auto' | 'off';
}

/** The simulated hardware. */
export interface EmulatorHardware {
  ramMb?: number;
  cpuCores?: number;
  storageMb?: number;
  screen?: { width: number; height: number };
  density?: number;
}

export interface CreateEmulatorOptions extends OperationOptions, EmulatorHardware {
  /** SDK package path of an installed system image. Chosen from `apiLevel` when left out. */
  systemImage?: string;
  apiLevel?: number;
  /** Device profile id, such as `pixel_9`. */
  profile?: string;
}

/** Keys of the `config.ini` of a virtual device for the hardware that was given. */
function hardwareSettings(hardware: EmulatorHardware): Record<string, string> {
  const settings: Record<string, string> = {};
  if (hardware.ramMb !== undefined) settings['hw.ramSize'] = `${hardware.ramMb}M`;
  if (hardware.cpuCores !== undefined) settings['hw.cpu.ncore'] = String(hardware.cpuCores);
  if (hardware.storageMb !== undefined) settings['disk.dataPartition.size'] = `${hardware.storageMb}M`;
  if (hardware.density !== undefined) settings['hw.lcd.density'] = String(hardware.density);
  if (hardware.screen) {
    settings['hw.lcd.width'] = String(hardware.screen.width);
    settings['hw.lcd.height'] = String(hardware.screen.height);
  }
  return settings;
}

/** Everything a virtual device writes once it runs. Its configuration is not among them. */
const DATA_FILES =
  /^(?:userdata-qemu\.img|cache\.img|encryptionkey\.img|sdcard\.img|.*\.qcow2|bootcompleted\.ini|read-snapshot\.txt|snapshots|data)$/;

const SNAPSHOT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export class Emulators {
  readonly #host: Host;
  readonly #config: Config;
  readonly #sdk: AndroidSdk;
  readonly #adb: Adb;
  readonly #devices: Devices;
  readonly #runner: ProcessRunner;

  constructor(
    host: Host,
    config: Config,
    sdk: AndroidSdk,
    adb: Adb,
    devices: Devices,
    runner: ProcessRunner,
  ) {
    this.#host = host;
    this.#config = config;
    this.#sdk = sdk;
    this.#adb = adb;
    this.#devices = devices;
    this.#runner = runner;
  }

  async #home(): Promise<string> {
    const candidates = avdDirectories(this.#host);
    for (const path of candidates) if (await isDirectory(path)) return path;
    return candidates[0] as string;
  }

  /** Serial by virtual device name, for every running emulator. */
  async #running(signal?: AbortSignal): Promise<Map<string, string>> {
    if (!(await this.#sdk.findTool('adb'))) return new Map();
    const serials = (await this.#adb.devices(signal))
      .map((device) => device.serial)
      .filter((serial) => serial.startsWith('emulator-'));
    const names = await Promise.all(serials.map((serial) => readAvdName(this.#adb, serial, signal)));
    return new Map(
      serials.flatMap((serial, index) => (names[index] ? [[names[index], serial] as const] : [])),
    );
  }

  /** Every configured emulator. Read straight from disk, so no Android tool has to be started. */
  async list(options: { signal?: AbortSignal } = {}): Promise<EmulatorSummary[]> {
    const home = await this.#home();
    const files = (await readdir(home).catch(() => [])).filter((name) => name.endsWith('.ini')).sort();
    if (files.length === 0) return [];
    const [running, sdk] = await Promise.all([this.#running(options.signal), this.#sdk.locate()]);
    const emulators = await Promise.all(
      files.map(async (file): Promise<EmulatorSummary | undefined> => {
        const name = basename(file, '.ini');
        const pointer = parseProperties((await readTextIfExists(join(home, file))) ?? '');
        // The absolute path goes stale when the directory is moved, the relative one does not.
        const absolute = pointer.get('path');
        const relative = pointer.get('path.rel');
        const path =
          absolute && (await isDirectory(absolute))
            ? absolute
            : relative
              ? join(dirname(home), relative)
              : join(home, `${name}.avd`);
        const text = await readTextIfExists(join(path, 'config.ini'));
        if (text === undefined) return undefined;
        const config = parseAvdConfig(text);
        const deviceId = running.get(name) ?? null;
        return {
          name,
          ...config,
          displayName: config.displayName || name,
          running: deviceId !== null,
          deviceId,
          systemImageInstalled:
            sdk !== undefined &&
            config.systemImage !== null &&
            (await isDirectory(join(sdk.path, ...config.systemImage.split(';')))),
          path,
        };
      }),
    );
    return emulators.filter((emulator) => emulator !== undefined);
  }

  /** Finds an emulator by name, or by the serial it is running as. */
  async get(reference: string, options: { signal?: AbortSignal } = {}): Promise<EmulatorSummary> {
    const emulators = await this.list(options);
    const target = (await this.#config.aliases())[reference]?.replace(/^avd:/, '') ?? reference;
    const wanted = target.toLowerCase();
    const found =
      emulators.find((emulator) => emulator.name === target || emulator.deviceId === target) ??
      emulators.find((emulator) =>
        [emulator.name, emulator.displayName].some((name) => name.toLowerCase() === wanted),
      );
    if (found) return found;
    throw new MacaronError('EMULATOR_NOT_FOUND', `There is no emulator named "${reference}".`, {
      suggestion:
        emulators.length === 0
          ? 'Create one with "macaron emulator create".'
          : `Available: ${emulators.map((emulator) => emulator.name).join(', ')}.`,
      details: { emulators: emulators.map((emulator) => emulator.name) },
    });
  }

  async profiles(options: { signal?: AbortSignal } = {}): Promise<DeviceProfile[]> {
    const result = await this.#sdk.run('avdmanager', ['list', 'device'], { ...options, timeout: 60_000 });
    return parseDeviceProfiles(result.stdout.toString('utf8'));
  }

  /** System images installed for this host's CPU, best first. */
  async systemImages(): Promise<SdkPackage[]> {
    const abi = hostAbi(this.#host);
    const remaining = (await this.#sdk.packages()).filter((entry) => entry.path.endsWith(`;${abi}`));
    const sorted: SdkPackage[] = [];
    for (let best = chooseSystemImage(remaining, abi); best; best = chooseSystemImage(remaining, abi)) {
      sorted.push(best);
      remaining.splice(remaining.indexOf(best), 1);
    }
    return sorted;
  }

  /** Validates options and resolves the system image, without creating anything. */
  async planCreate(
    name: string,
    options: CreateEmulatorOptions = {},
  ): Promise<{ systemImage: string; profile: string }> {
    await this.#assertNameIsFree(name, options.signal);
    const packages = await this.#sdk.packages();
    const abi = hostAbi(this.#host);
    const setting = async (key: 'emulator.apiLevel' | 'emulator.profile') =>
      (await this.#config.get(key))?.value;
    const apiLevel = options.apiLevel ?? toNumber(await setting('emulator.apiLevel')) ?? undefined;
    const image = options.systemImage
      ? packages.find((entry) => entry.path === options.systemImage?.replaceAll('/', ';'))
      : chooseSystemImage(packages, abi, apiLevel);
    if (!image) {
      const wanted = options.systemImage ?? `system-images;android-${apiLevel ?? 36};google_apis;${abi}`;
      throw new MacaronError(
        'SYSTEM_IMAGE_NOT_FOUND',
        options.systemImage
          ? `System image ${options.systemImage} is not installed.`
          : `No ${abi} system image${apiLevel ? ` for API ${apiLevel}` : ''} is installed.`,
        { suggestion: `Install one with: macaron sdk install "${wanted}"`, details: { systemImage: wanted } },
      );
    }
    return {
      systemImage: image.path,
      profile: options.profile ?? (await setting('emulator.profile')) ?? 'medium_phone',
    };
  }

  async create(name: string, options: CreateEmulatorOptions = {}): Promise<EmulatorSummary> {
    const { signal } = options;
    const { systemImage, profile } = await this.planCreate(name, options);
    options.onProgress?.({
      operation: 'emulator.create',
      stage: 'creating',
      message: `Creating ${name}`,
      percent: null,
    });
    const result = await this.#sdk.run(
      'avdmanager',
      ['create', 'avd', '--name', name, '--package', systemImage, '--device', profile],
      // Declines the offer to define a hardware profile by hand.
      { signal, timeout: 120_000, input: 'no\n' },
    );
    const created = (await this.list({ signal })).find((emulator) => emulator.name === name);
    if (result.exitCode !== 0 || !created) {
      const output = `${result.stdout.toString('utf8')}\n${result.stderr}`;
      const reason = /Error: (.*)/.exec(output)?.[1] ?? 'avdmanager failed.';
      throw new MacaronError('EMULATOR_CREATE_FAILED', `Could not create ${name}: ${reason}`, {
        suggestion: /device/i.test(reason)
          ? 'List device profiles with "macaron emulator profiles".'
          : undefined,
        details: {
          exitCode: result.exitCode,
          output: output
            .trim()
            .split(/[\r\n]+/)
            .slice(-10),
        },
      });
    }
    await this.#writeConfig(created.path, { 'avd.ini.displayname': name, ...hardwareSettings(options) });
    return this.get(name, { signal });
  }

  async #writeConfig(directory: string, updates: Record<string, string>): Promise<void> {
    const file = join(directory, 'config.ini');
    await writeFileAtomic(file, updateProperties((await readTextIfExists(file)) ?? '', updates));
  }

  async #assertStopped(emulator: EmulatorSummary): Promise<void> {
    // ADB loses sight of an emulator while it restarts. Its files must not be touched then either.
    if (!emulator.running && (await lockOwner(join(emulator.path, LOCK_FILE))) !== 'running') return;
    throw new MacaronError('EMULATOR_RUNNING', `${emulator.name} is running.`, {
      suggestion: `Stop it first with "macaron emulator stop ${emulator.name}".`,
    });
  }

  async #assertNameIsFree(name: string, signal?: AbortSignal): Promise<void> {
    if (!EMULATOR_NAME.test(name)) {
      throw new MacaronError('INVALID_ARGUMENT', `"${name}" is not a valid emulator name.`, {
        suggestion: 'Use letters, digits, dots, dashes and underscores only.',
      });
    }
    if ((await this.list({ signal })).some((entry) => entry.name.toLowerCase() === name.toLowerCase())) {
      throw new MacaronError('EMULATOR_EXISTS', `An emulator named "${name}" already exists.`, {
        suggestion: 'Choose another name, or delete the existing one with "macaron emulator delete".',
      });
    }
  }

  /** Changes the hardware of an emulator. Its apps and data stay. */
  async configure(
    reference: string,
    hardware: EmulatorHardware,
    options: { signal?: AbortSignal } = {},
  ): Promise<EmulatorSummary> {
    const emulator = await this.get(reference, options);
    await this.#assertStopped(emulator);
    const { storageMb } = hardware;
    if (storageMb !== undefined && storageMb < (emulator.storageMb ?? 0)) {
      const used = await stat(join(emulator.path, 'userdata-qemu.img')).catch(() => undefined);
      // The emulator grows an existing disk, but cannot shrink it.
      if (used) {
        throw new MacaronError(
          'INVALID_ARGUMENT',
          `The storage of ${emulator.name} cannot be made smaller.`,
          {
            suggestion: `Delete its data first with "macaron emulator reset ${emulator.name}".`,
            details: { storageMb: emulator.storageMb },
          },
        );
      }
    }
    await this.#writeConfig(emulator.path, hardwareSettings(hardware));
    return this.get(emulator.name, options);
  }

  /** Creates an emulator with the same configuration as another. Apps and data are not copied. */
  async clone(
    reference: string,
    name: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<EmulatorSummary> {
    const source = await this.get(reference, options);
    await this.#assertNameIsFree(name, options.signal);
    const home = await this.#home();
    const config = (await readTextIfExists(join(source.path, 'config.ini'))) ?? '';
    const target = join(home, `${name}.avd`);
    await mkdir(target);
    try {
      const own = Object.fromEntries(
        ['AvdId', 'avd.id', 'avd.name']
          .filter((key) => {
            const value = parseProperties(config).get(key);
            // Placeholders such as "<build>" are the same for every emulator.
            return value !== undefined && !value.startsWith('<');
          })
          .map((key) => [key, name]),
      );
      await writeFileAtomic(
        join(target, 'config.ini'),
        updateProperties(config, { ...own, 'avd.ini.displayname': name }),
      );
      const pointer = (await readTextIfExists(join(home, `${source.name}.ini`))) ?? '';
      // Written last: without it the emulator does not exist.
      await writeFileAtomic(
        join(home, `${name}.ini`),
        updateProperties(pointer, { path: target, 'path.rel': `avd/${name}.avd` }),
      );
    } catch (error) {
      await rm(target, { recursive: true, force: true });
      throw error;
    }
    return this.get(name, options);
  }

  /** Deletes apps, data and snapshots, so that the emulator starts as if new. Its configuration stays. */
  async reset(reference: string, options: { signal?: AbortSignal } = {}): Promise<EmulatorSummary> {
    const emulator = await this.get(reference, options);
    await this.#assertStopped(emulator);
    const files = (await readdir(emulator.path)).filter((name) => DATA_FILES.test(name));
    for (const name of files) await rm(join(emulator.path, name), { recursive: true, force: true });
    return emulator;
  }

  /** Saved snapshots, newest first. Includes `default_boot`, which emulators save when they stop. */
  async snapshots(reference: string, options: { signal?: AbortSignal } = {}): Promise<Snapshot[]> {
    return this.#readSnapshots(await this.get(reference, options));
  }

  async #readSnapshots(emulator: EmulatorSummary): Promise<Snapshot[]> {
    const root = join(emulator.path, 'snapshots');
    const snapshots = await Promise.all(
      (await readdir(root).catch(() => [])).map(async (name): Promise<Snapshot | undefined> => {
        const directory = join(root, name);
        const saved = await stat(join(directory, 'snapshot.pb')).catch(() => undefined);
        const files = await readdir(directory).catch(() => []);
        // Without a copy of the memory it was only prepared, or saving it failed.
        if (!saved || !files.some((file) => file.startsWith('ram.'))) return undefined;
        const sizes = await Promise.all(files.map(async (file) => (await stat(join(directory, file))).size));
        return {
          name,
          createdAt: saved.mtime.toISOString(),
          bytes: sizes.reduce((sum, size) => sum + size, 0),
        };
      }),
    );
    return snapshots
      .filter((snapshot) => snapshot !== undefined)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Saves, loads or deletes a snapshot. Only the emulator itself can do this, so it has to be running. */
  async #snapshotCommand(
    action: 'save' | 'load' | 'delete',
    reference: string,
    name: string,
    options: OperationOptions,
  ): Promise<{ emulator: EmulatorSummary; serial: string }> {
    // The emulator would replace other characters without saying so.
    if (!SNAPSHOT_NAME.test(name)) {
      throw new MacaronError('INVALID_ARGUMENT', `"${name}" is not a valid snapshot name.`, {
        suggestion: 'Use letters, digits, dots, dashes and underscores only.',
      });
    }
    const { signal } = options;
    const emulator = await this.get(reference, { signal });
    if (action !== 'save') await this.#assertSnapshot(emulator, name);
    const { deviceId } = emulator;
    if (deviceId === null) {
      throw new MacaronError('EMULATOR_NOT_RUNNING', `${emulator.name} is not running.`, {
        suggestion:
          action === 'load'
            ? `Start it from the snapshot with "macaron emulator start ${emulator.name} --snapshot ${name}".`
            : `Start it first with "macaron emulator start ${emulator.name}".`,
        details: { emulator: emulator.name },
      });
    }
    const verb = { save: 'Saving', load: 'Loading', delete: 'Deleting' }[action];
    options.onProgress?.({
      operation: `emulator.snapshot.${action}`,
      stage: action,
      message: `${verb} ${name}`,
      percent: null,
    });
    const result = await this.#adb.run(['emu', 'avd', 'snapshot', action, name], {
      serial: deviceId,
      signal,
      timeout: 5 * 60_000,
    });
    // Failures are reported in the text, never through the exit code.
    const output = result.stdout.toString('utf8');
    if (!/^OK\s*$/m.test(output)) {
      const reasons = [...output.matchAll(/^KO: *(.*?)\s*$/gm)].map((match) => match[1]);
      throw new MacaronError(
        'SNAPSHOT_FAILED',
        `${emulator.name} could not ${action} ${name}: ${reasons.at(-1) ?? (output.trim() || 'no answer')}`,
        {
          suggestion:
            action === 'load'
              ? 'Android restarts after a failed load. The emulator may be unable to load snapshots without hardware acceleration.'
              : undefined,
          details: { emulator: emulator.name, snapshot: name, output: output.trim() },
        },
      );
    }
    return { emulator, serial: deviceId };
  }

  async #assertSnapshot(emulator: EmulatorSummary, name: string): Promise<void> {
    const snapshots = await this.#readSnapshots(emulator);
    if (snapshots.some((snapshot) => snapshot.name === name)) return;
    throw new MacaronError('SNAPSHOT_NOT_FOUND', `${emulator.name} has no snapshot named "${name}".`, {
      suggestion:
        snapshots.length === 0
          ? `Save one with "macaron emulator snapshot save ${emulator.name} <name>".`
          : `Available: ${snapshots.map((snapshot) => snapshot.name).join(', ')}.`,
      details: { snapshots: snapshots.map((snapshot) => snapshot.name) },
    });
  }

  /** Saves the complete state of a running emulator. An existing snapshot of the same name is replaced. */
  async saveSnapshot(reference: string, name: string, options: OperationOptions = {}): Promise<Snapshot> {
    const { emulator } = await this.#snapshotCommand('save', reference, name, options);
    const saved = (await this.#readSnapshots(emulator)).find((snapshot) => snapshot.name === name);
    if (saved) return saved;
    throw new MacaronError('SNAPSHOT_FAILED', `${emulator.name} did not write the snapshot ${name}.`, {
      suggestion: 'Check that there is enough free disk space.',
      details: { emulator: emulator.name, snapshot: name },
    });
  }

  /** Puts a running emulator back into a saved state. Everything since then is lost. */
  async loadSnapshot(reference: string, name: string, options: OperationOptions = {}): Promise<Device> {
    const { emulator, serial } = await this.#snapshotCommand('load', reference, name, options);
    // ADB loses its connection and needs a moment to find the emulator again.
    return this.#waitUntilReady(serial, emulator.name, options);
  }

  async deleteSnapshot(reference: string, name: string, options: OperationOptions = {}): Promise<void> {
    await this.#snapshotCommand('delete', reference, name, options);
  }

  async #freePort(taken: ReadonlySet<number>): Promise<number> {
    const { platform } = this.#host;
    for (let port = FIRST_PORT; port <= LAST_PORT; port += 2) {
      if (taken.has(port)) continue;
      // The emulator uses a pair: the console port, and the next one for ADB.
      if ((await portIsFree(port, platform)) && (await portIsFree(port + 1, platform))) return port;
    }
    throw new MacaronError('EMULATOR_START_FAILED', 'Every emulator port is in use.', {
      suggestion: 'Stop an emulator with "macaron emulator stop".',
    });
  }

  /** Where the output of a running emulator is written. */
  logFile(name: string): string {
    return join(stateDirectory(this.#host), 'emulators', `${name}.log`);
  }

  /**
   * Starts an emulator, or returns it if it is already running.
   *
   * The emulator is a background process that outlives this one. Cancelling stops it again if it was started
   * by this call. A boot timeout leaves it running, since it may only need longer.
   */
  async start(name: string, options: StartEmulatorOptions = {}): Promise<Device> {
    const { signal, onProgress } = options;
    const operation = 'emulator.start';
    const emulator = await this.get(name, { signal });
    if (options.snapshot !== undefined) await this.#assertSnapshot(emulator, options.snapshot);
    if (emulator.deviceId !== null) {
      if (options.snapshot !== undefined) await this.#assertStopped(emulator);
      onProgress?.({
        operation,
        stage: 'already-running',
        message: `${emulator.name} is already running`,
        percent: null,
      });
      const device = await this.#devices.get(emulator.deviceId, { signal });
      return options.wait ? this.#waitUntilReady(device.id, emulator.name, options) : device;
    }
    if (!emulator.systemImageInstalled) {
      throw new MacaronError(
        'SYSTEM_IMAGE_NOT_FOUND',
        `The system image of ${emulator.name} is not installed.`,
        {
          suggestion: emulator.systemImage
            ? `Install it with: macaron sdk install "${emulator.systemImage}"`
            : undefined,
          details: { systemImage: emulator.systemImage },
        },
      );
    }

    const taken = new Set(
      (await this.#adb.devices(signal)).flatMap(
        (device) => toNumber(/^emulator-(\d+)$/.exec(device.serial)?.[1]) ?? [],
      ),
    );
    // Another emulator can claim the port between our check and its use. Move on to the next one if so.
    for (;;) {
      const port = await this.#freePort(taken);
      const started = await this.#launch(emulator, port, options);
      if (started !== 'port-taken') return started;
      taken.add(port);
    }
  }

  async #launch(
    emulator: EmulatorSummary,
    port: number,
    options: StartEmulatorOptions,
  ): Promise<Device | 'port-taken'> {
    const { signal, onProgress } = options;
    const { name } = emulator;
    const serial = `emulator-${port}`;
    const { env: hostEnv, platform } = this.#host;
    const noDisplay = platform === 'linux' && !hostEnv.DISPLAY && !hostEnv.WAYLAND_DISPLAY;
    const args = ['-avd', name, '-port', String(port)];
    if (options.headless ?? noDisplay) args.push('-no-window', '-no-audio', '-no-boot-anim');
    if (options.coldBoot) args.push('-no-snapshot-load');
    if (options.snapshot !== undefined) args.push('-snapshot', options.snapshot);
    const env = await this.#sdk.toolEnvironment();
    if (options.acceleration === 'off') {
      args.push('-accel', 'off');
      // Without this the emulator refuses to run unaccelerated.
      env.ANDROID_I_WANT_MY_TCG = 'yes';
    }
    const lock = join(emulator.path, LOCK_FILE);
    if ((await lockOwner(lock)) === 'defunct') await rm(lock, { force: true });
    onProgress?.({
      operation: 'emulator.start',
      stage: 'launching',
      message: `Launching ${name}`,
      percent: null,
    });
    const logFile = this.logFile(name);
    const child: DetachedProcess = await this.#runner.detach(await this.#sdk.tool('emulator'), args, {
      logFile,
      env,
    });
    try {
      const limit = options.acceleration === 'off' ? APPEAR_UNACCELERATED_MS : APPEAR_MS;
      const deadline = performance.now() + limit;
      for (;;) {
        const exited = child.exit !== undefined;
        // Asking the emulator for its name proves that this port is ours and not another emulator's.
        if (!exited && (await readAvdName(this.#adb, serial, signal)) === name) break;
        if (exited) {
          if (!(await portIsFree(port, platform))) return 'port-taken';
          throw await this.#exitError(name, logFile);
        }
        if (performance.now() > deadline) {
          await child.kill();
          throw new MacaronError(
            'EMULATOR_START_FAILED',
            `${name} did not appear in ADB within ${limit / 1000}s.`,
            {
              suggestion: `See what the emulator reported in ${logFile}.`,
              details: { logFile },
            },
          );
        }
        await sleep(500, signal);
      }
      if (options.snapshot !== undefined)
        await this.#assertSnapshotUsed(name, options.snapshot, logFile, signal);
      if (options.wait) {
        return await this.#waitUntilReady(serial, name, options, async () => {
          if (child.exit !== undefined) throw await this.#exitError(name, logFile);
        });
      }
      onProgress?.({
        operation: 'emulator.start',
        stage: 'booting',
        message: `${name} is booting`,
        percent: null,
      });
      return await this.#devices.get(serial, { signal });
    } catch (error) {
      if (signal?.aborted) await child.kill();
      throw error;
    } finally {
      child.release();
    }
  }

  /** The emulator boots from scratch when it cannot load a snapshot, and says so only in its output. */
  async #assertSnapshotUsed(
    name: string,
    snapshot: string,
    logFile: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const deadline = performance.now() + SNAPSHOT_LOAD_MS;
    while (performance.now() < deadline) {
      const result = snapshotResult((await readTextIfExists(logFile)) ?? '', snapshot);
      if (result === 'loaded') return;
      if (result === 'failed') {
        throw new MacaronError('SNAPSHOT_FAILED', `${name} could not load the snapshot ${snapshot}.`, {
          suggestion:
            'It is running and boots from scratch instead. Snapshots may not load without hardware acceleration, or after the emulator was updated.',
          details: { emulator: name, snapshot, running: true, logFile },
        });
      }
      await sleep(250, signal);
    }
  }

  async #exitError(name: string, logFile: string): Promise<MacaronError> {
    const log = (await readTextIfExists(logFile)) ?? '';
    const { message, suggestion } = explainEmulatorExit(log);
    return new MacaronError('EMULATOR_START_FAILED', `${name} could not start. ${message}`, {
      suggestion,
      details: { logFile, output: log.trim().split(/\r?\n/).slice(-10) },
    });
  }

  async #waitUntilReady(
    serial: string,
    name: string,
    options: StartEmulatorOptions,
    check?: () => Promise<void>,
  ): Promise<Device> {
    await waitForBoot(this.#adb, serial, {
      operation: 'emulator.start',
      signal: options.signal,
      timeout: options.timeout,
      onProgress: options.onProgress,
      check,
      onTimeout: (stage, timeout) =>
        new MacaronError(
          'EMULATOR_BOOT_TIMEOUT',
          `${name} did not finish booting within ${timeout / 1000}s.`,
          {
            suggestion: `It is still running. Keep waiting with "macaron device wait --device ${serial}", or allow more time with --timeout.`,
            details: { device: serial, stage, running: true, logFile: this.logFile(name) },
          },
        ),
    });
    return this.#devices.get(serial, { signal: options.signal });
  }

  /** Shuts down one emulator, saving its state as usual. Others are not affected. */
  async stop(reference: string, options: OperationOptions = {}): Promise<EmulatorSummary> {
    const { signal } = options;
    const emulator = await this.get(reference, { signal });
    const { deviceId, name } = emulator;
    if (deviceId === null) {
      throw new MacaronError('EMULATOR_NOT_RUNNING', `${name} is not running.`, {
        details: { emulator: name },
      });
    }
    options.onProgress?.({
      operation: 'emulator.stop',
      stage: 'stopping',
      message: `Stopping ${name}`,
      percent: null,
    });
    await this.#adb.run(['emu', 'kill'], { serial: deviceId, signal });
    // ADB forgets the emulator before it has finished writing its disk, so wait for the process as well.
    const deadline = performance.now() + 60_000;
    while (performance.now() < deadline) {
      const visible = (await this.#adb.devices(signal)).some((device) => device.serial === deviceId);
      if (!visible && (await lockOwner(join(emulator.path, LOCK_FILE))) !== 'running') {
        return { ...emulator, running: false, deviceId: null };
      }
      await sleep(250, signal);
    }
    throw new MacaronError('EMULATOR_STOP_FAILED', `${name} did not shut down within 60s.`, {
      details: { emulator: name, device: deviceId },
    });
  }

  async restart(reference: string, options: StartEmulatorOptions = {}): Promise<Device> {
    const { name } = await this.stop(reference, options);
    return this.start(name, options);
  }

  /** Deletes an emulator and everything stored on it. */
  async delete(reference: string, options: { signal?: AbortSignal } = {}): Promise<EmulatorSummary> {
    const emulator = await this.get(reference, options);
    await this.#assertStopped(emulator);
    const result = await this.#sdk.run('avdmanager', ['delete', 'avd', '--name', emulator.name], {
      ...options,
      timeout: 60_000,
    });
    if (result.exitCode !== 0) {
      const output = `${result.stdout.toString('utf8')}\n${result.stderr}`;
      throw new MacaronError(
        'TOOL_FAILED',
        /Error: (.*)/.exec(output)?.[1] ?? `Could not delete ${emulator.name}.`,
        {
          details: { tool: 'avdmanager', exitCode: result.exitCode },
        },
      );
    }
    return emulator;
  }
}
