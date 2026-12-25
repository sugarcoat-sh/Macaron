import { MacaronError } from './errors.ts';
import type { DeviceStatus } from './models.ts';
import { type ProcessRunner, type RunOptions, type RunResult, splitLines } from './process.ts';
import type { AndroidSdk } from './sdk.ts';

/** One row of `adb devices -l`. */
export interface AdbDevice {
  serial: string;
  /** State as reported by ADB, such as `device`, `offline` or `unauthorized`. */
  state: string;
  properties: Record<string, string>;
}

const ADB_STATES =
  'device|offline|unauthorized|authorizing|connecting|recovery|rescue|sideload|bootloader|host|detached|no permissions|unknown';

// mDNS serials can contain spaces ("adb-R5CT (2)._adb-tls-connect._tcp"), so anchor on the state instead.
const DEVICE_LINE = new RegExp(`^(\\S.*?)\\s+(${ADB_STATES})\\b(.*)$`);

export function parseDevices(output: string): AdbDevice[] {
  const devices: AdbDevice[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('*') || line.startsWith('List of devices') || line.startsWith('adb server')) continue;
    const match = DEVICE_LINE.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const properties: Record<string, string> = {};
    for (const [, key, value] of (match[3] ?? '').matchAll(/(?:^|\s)([a-z_]+):(\S+)/g)) {
      if (key && value) properties[key] = value;
    }
    const usb = /(?:^|\s)usb:(\S+)/.exec(match[3] ?? '');
    if (usb?.[1]) properties.usb = usb[1];
    devices.push({ serial: match[1], state: match[2], properties });
  }
  return devices;
}

/** Status implied by the ADB state alone. `device` still needs a boot check before it counts as ready. */
export function statusFromState(state: string): DeviceStatus {
  switch (state) {
    case 'device':
      return 'booting';
    case 'offline':
    case 'connecting':
    case 'detached':
      return 'offline';
    case 'unauthorized':
    case 'authorizing':
      return 'unauthorized';
    case 'no permissions':
      return 'no-permissions';
    case 'recovery':
    case 'rescue':
    case 'sideload':
    case 'bootloader':
      return 'recovery';
    default:
      return 'unknown';
  }
}

export function parseGetprop(output: string): Map<string, string> {
  const properties = new Map<string, string>();
  // Values may span lines, so match whole [key]: [value] pairs rather than splitting.
  for (const [, key, value] of output.matchAll(/^\[([^\]]+)\]: \[([\s\S]*?)\]\r?$/gm)) {
    if (key) properties.set(key, value ?? '');
  }
  return properties;
}

/** Quotes an argument for the device's shell, which re-parses everything passed to `adb shell`. */
export function quoteForDevice(argument: string): string {
  return /^[\w@%+=:,./-]+$/.test(argument) ? argument : `'${argument.replaceAll("'", "'\\''")}'`;
}

/** Decodes the `adb track-devices` stream: four hex digits of length, then that many bytes. */
export class TrackDevicesDecoder {
  #buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): string[] {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    const messages: string[] = [];
    while (this.#buffer.length >= 4) {
      const header = this.#buffer.toString('latin1', 0, 4);
      if (!/^[0-9a-fA-F]{4}$/.test(header)) {
        throw new MacaronError('ADB_SERVER_FAILED', 'ADB sent a device list that could not be read.');
      }
      const end = 4 + Number.parseInt(header, 16);
      if (this.#buffer.length < end) break;
      messages.push(this.#buffer.toString('utf8', 4, end));
      this.#buffer = this.#buffer.subarray(end);
    }
    return messages;
  }
}

/** Turns ADB's own failure messages into typed errors. Returns undefined for anything unrecognised. */
export function translateAdbError(stderr: string, serial?: string): MacaronError | undefined {
  const details = { ...(serial === undefined ? {} : { device: serial }), stderr: stderr.trim() };
  const name = serial ?? 'The device';
  if (/device unauthorized|device still authorizing/.test(stderr)) {
    return new MacaronError('DEVICE_UNAUTHORIZED', `${name} has not authorised this computer.`, {
      suggestion: 'Unlock the device and accept the "Allow USB debugging" prompt.',
      details,
    });
  }
  if (/insufficient permissions|no permissions/.test(stderr)) {
    return new MacaronError('PERMISSION_DENIED', `This user is not allowed to access ${name} over USB.`, {
      suggestion:
        'On Linux, add udev rules for the device: https://developer.android.com/studio/run/device#setting-up',
      details,
    });
  }
  if (/device offline|error: closed|device still connecting/.test(stderr)) {
    return new MacaronError('DEVICE_OFFLINE', `${name} is offline.`, {
      suggestion: 'Reconnect the device, or wait for it with "macaron device wait".',
      details,
    });
  }
  if (/device '.*' not found|no devices\/emulators found|device not found/.test(stderr)) {
    return new MacaronError('DEVICE_NOT_FOUND', `${name} is not connected.`, {
      suggestion: 'Run "macaron device list" to see connected devices.',
      details,
    });
  }
  if (
    /cannot connect to daemon|failed to start daemon|failed to check server version|could not (read|install).*smartsocket/i.test(
      stderr,
    )
  ) {
    return new MacaronError('ADB_SERVER_FAILED', 'The ADB server could not be started.', {
      suggestion: 'Check that nothing else uses port 5037, then try "macaron raw adb -- kill-server".',
      details,
    });
  }
  return undefined;
}

export interface AdbOptions extends RunOptions {
  serial?: string;
  /** Return the result instead of throwing when ADB exits with a failure Macaron does not recognise. */
  allowFailure?: boolean;
}

/** Long enough for slow devices, short enough that a hung connection never blocks a script for good. */
const DEFAULT_TIMEOUT_MS = 60_000;

/** Runs `adb`. One instance is shared by everything that talks to devices. */
export class Adb {
  readonly #sdk: AndroidSdk;
  readonly #runner: ProcessRunner;
  #server: Promise<void> | undefined;

  constructor(sdk: AndroidSdk, runner: ProcessRunner) {
    this.#sdk = sdk;
    this.#runner = runner;
  }

  /**
   * Starts the server up front. If an ordinary command had to start it, the server would inherit that
   * command's output pipes and keep them open.
   */
  async #ensureServer(signal?: AbortSignal): Promise<void> {
    this.#server ??= (async () => {
      const result = await this.#sdk.run('adb', ['start-server'], { timeout: 30_000, signal });
      if (result.exitCode === 0) return;
      throw (
        translateAdbError(result.stderr) ??
        new MacaronError('ADB_SERVER_FAILED', 'The ADB server could not be started.', {
          details: { stderr: result.stderr.trim() },
        })
      );
    })();
    try {
      await this.#server;
    } catch (error) {
      this.#server = undefined;
      throw error;
    }
  }

  async run(args: readonly string[], options: AdbOptions = {}): Promise<RunResult> {
    const { serial, allowFailure, ...rest } = options;
    await this.#ensureServer(options.signal);
    const target = serial === undefined ? [] : ['-s', serial];
    const result = await this.#sdk.run('adb', [...target, ...args], { timeout: DEFAULT_TIMEOUT_MS, ...rest });
    if (result.exitCode === 0) return result;
    const known = /^(adb|error):/m.test(result.stderr) ? translateAdbError(result.stderr, serial) : undefined;
    if (known) throw known;
    if (allowFailure) return result;
    const stdout = result.stdout.toString('utf8').trim().slice(-4000);
    const stderr = result.stderr.trim();
    const fallback = `adb ${args[0] ?? ''} failed with exit code ${result.exitCode}.`;
    throw new MacaronError('TOOL_FAILED', stderr || stdout || fallback, {
      details: { tool: 'adb', exitCode: result.exitCode, stdout, stderr },
    });
  }

  /**
   * Runs a command on the device and returns its output. An array is quoted argument by argument; a string is
   * handed to the device's shell as written.
   */
  async shell(
    serial: string,
    command: string | readonly string[],
    options: AdbOptions = {},
  ): Promise<string> {
    const line = typeof command === 'string' ? command : command.map(quoteForDevice).join(' ');
    const result = await this.run(['shell', line], { ...options, serial });
    return result.stdout.toString('utf8').replaceAll('\r\n', '\n');
  }

  async devices(signal?: AbortSignal): Promise<AdbDevice[]> {
    const result = await this.run(['devices', '-l'], { signal, timeout: 15_000 });
    return parseDevices(result.stdout.toString('utf8'));
  }

  /** Yields the full device list each time it changes, starting with the current one. */
  async *track(signal?: AbortSignal): AsyncGenerator<AdbDevice[], void, void> {
    await this.#ensureServer(signal);
    const decoder = new TrackDevicesDecoder();
    const env = await this.#sdk.toolEnvironment();
    for await (const chunk of this.#runner.stream(await this.#sdk.tool('adb'), ['track-devices', '-l'], {
      signal,
      env,
    })) {
      for (const message of decoder.push(chunk)) yield parseDevices(message);
    }
  }

  /** Yields the output of a long-running device command line by line. */
  lines(
    serial: string,
    args: readonly string[],
    signal?: AbortSignal,
    options: Pick<RunOptions, 'shielded' | 'feed'> = {},
  ): AsyncGenerator<string, void, void> {
    return splitLines(this.stream(serial, args, signal, options));
  }

  /** The same as it arrives, for output that is not text. */
  async *stream(
    serial: string,
    args: readonly string[],
    signal?: AbortSignal,
    options: Pick<RunOptions, 'shielded' | 'feed'> = {},
  ): AsyncGenerator<Buffer, void, void> {
    await this.#ensureServer(signal);
    const env = await this.#sdk.toolEnvironment();
    try {
      yield* this.#runner.stream(await this.#sdk.tool('adb'), ['-s', serial, ...args], {
        ...options,
        signal,
        env,
      });
    } catch (error) {
      if (error instanceof MacaronError && error.code === 'TOOL_FAILED') {
        throw translateAdbError(error.message, serial) ?? error;
      }
      throw error;
    }
  }

  /** Runs `adb` attached to the current terminal. */
  async attach(
    args: readonly string[],
    options: { serial?: string; signal?: AbortSignal } = {},
  ): Promise<number> {
    await this.#ensureServer(options.signal);
    const target = options.serial === undefined ? [] : ['-s', options.serial];
    const env = await this.#sdk.toolEnvironment();
    return this.#runner.attach(await this.#sdk.tool('adb'), [...target, ...args], {
      signal: options.signal,
      env,
    });
  }
}
