import { type Adb, type AdbDevice, parseGetprop, statusFromState } from './adb.ts';
import { Apps } from './apps.ts';
import type { Bundletool } from './bundletool.ts';
import { MacaronError } from './errors.ts';
import { Files } from './files.ts';
import type { Host } from './host.ts';
import { Input } from './input.ts';
import { Logs } from './logs.ts';
import type { DeviceInfo, DeviceStatus, DeviceSummary } from './models.ts';
import { Network } from './network.ts';
import type { OperationOptions } from './progress.ts';
import { bootStage, waitForBoot } from './readiness.ts';
import type { Scrcpy } from './scrcpy.ts';
import { parseScreenSize, Screen } from './screen.ts';
import type { AndroidSdk } from './sdk.ts';
import { Ui } from './ui.ts';
import { sleep, toNumber } from './util.ts';

/** What device objects need from the rest of Macaron. Internal. */
export interface DeviceContext {
  adb: Adb;
  bundletool: Bundletool;
  scrcpy: Scrcpy;
  sdk: AndroidSdk;
  host: Host;
}

function connectionOf(serial: string, emulator: boolean): DeviceSummary['connection'] {
  if (emulator) return 'emulator';
  return /:\d+$/.test(serial) || serial.includes('_adb-tls-connect') ? 'wifi' : 'usb';
}

/** Devices found on the network are named after their serial number: `adb-R5CT10ABCDE-x1y2z3._adb-tls-connect._tcp`. */
const DISCOVERED = /^adb-(.+)-\w+(?: \(\d+\))?\._adb-tls-connect\b/;

/** Whether ADB found it on the network by itself, which it does with every paired device, again and again. */
export const isDiscovered = (id: string) => DISCOVERED.test(id);

function meaningful(value: string | undefined): string | null {
  return value === undefined || value === '' || value === 'unknown' ? null : value;
}

export function parseBattery(output: string): DeviceInfo['battery'] {
  const level = toNumber(/^\s*level: (\d+)/m.exec(output)?.[1]);
  if (level === null) return null;
  // BatteryManager: 2 is charging, 5 is full.
  return { level, charging: ['2', '5'].includes(/^\s*status: (\d+)/m.exec(output)?.[1] ?? '') };
}

export function parseStorage(output: string): DeviceInfo['storage'] {
  const match = /\s(\d+)\s+(\d+)\s+(\d+)\s+\d+%/.exec(output);
  return match ? { totalBytes: Number(match[1]) * 1024, availableBytes: Number(match[3]) * 1024 } : null;
}

/** Combines a row of `adb devices` with what the device says about itself. */
export async function describeDevice(
  adb: Adb,
  entry: AdbDevice,
  aliases: Record<string, string>,
  signal?: AbortSignal,
): Promise<DeviceSummary> {
  let status: DeviceStatus = statusFromState(entry.state);
  let properties = new Map<string, string>();
  let avd: string | null = null;
  const emulatorSerial = entry.serial.startsWith('emulator-');
  if (entry.state === 'device') {
    try {
      properties = parseGetprop(await adb.shell(entry.serial, 'getprop', { signal, timeout: 15_000 }));
      status = properties.get('sys.boot_completed') === '1' ? 'ready' : 'booting';
    } catch (error) {
      if (signal?.aborted) throw error;
      // The connection dropped, or the device is too busy to answer. Either way it is not usable yet.
      status = 'offline';
    }
    avd = properties.get('ro.boot.qemu.avd_name') ?? properties.get('ro.kernel.qemu.avd_name') ?? null;
  }
  if (avd === null && emulatorSerial) {
    avd = await readAvdName(adb, entry.serial, signal);
    // The emulator itself answers, so it is Android inside it that has not come up yet.
    if (avd !== null && status === 'offline') status = 'booting';
  }
  const emulator =
    emulatorSerial || properties.get('ro.kernel.qemu') === '1' || properties.get('ro.boot.qemu') === '1';
  const manufacturer = meaningful(properties.get('ro.product.manufacturer'));
  const model =
    meaningful(properties.get('ro.product.model')) ?? entry.properties.model?.replaceAll('_', ' ') ?? null;
  const alias =
    Object.entries(aliases).find(
      ([, target]) => target === entry.serial || (avd !== null && target === `avd:${avd}`),
    )?.[0] ?? null;
  const product =
    manufacturer && model && !model.toLowerCase().startsWith(manufacturer.toLowerCase())
      ? `${manufacturer} ${model}`
      : model;
  const connection = connectionOf(entry.serial, emulator);
  const serial =
    meaningful(properties.get('ro.serialno')) ??
    DISCOVERED.exec(entry.serial)?.[1] ??
    (connection === 'usb' ? entry.serial : null);
  return {
    id: entry.serial,
    serial: emulator ? null : serial,
    name: alias ?? avd ?? product ?? entry.serial,
    alias,
    kind: emulator ? 'emulator' : 'physical',
    connection,
    status,
    avd,
    manufacturer,
    model,
    androidVersion: meaningful(properties.get('ro.build.version.release')),
    apiLevel: toNumber(properties.get('ro.build.version.sdk')),
    abi: meaningful(properties.get('ro.product.cpu.abi')),
  };
}

/** Asks the emulator process itself, which answers even while Android is still starting. */
export async function readAvdName(adb: Adb, serial: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const result = await adb.run(['emu', 'avd', 'name'], { serial, signal, timeout: 5000 });
    const [name, status] = result.stdout.toString('utf8').split(/\r?\n/);
    return name && status?.trim() === 'OK' ? name.trim() : null;
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

/** A connected device or running emulator. Get one from `macaron.devices` or `macaron.emulators.start`. */
export class Device {
  readonly apps: Apps;
  readonly logs: Logs;
  readonly screen: Screen;
  readonly input: Input;
  readonly ui: Ui;
  readonly files: Files;
  readonly network: Network;
  readonly #context: DeviceContext;
  #summary: DeviceSummary;

  constructor(context: DeviceContext, summary: DeviceSummary) {
    this.#context = context;
    this.#summary = summary;
    this.apps = new Apps(this, context);
    this.logs = new Logs(this, context);
    this.screen = new Screen(this, context);
    this.input = new Input(this, context);
    this.ui = new Ui(this, context);
    this.files = new Files(this, context);
    this.network = new Network(this, context);
  }

  get id(): string {
    return this.#summary.id;
  }

  get name(): string {
    return this.#summary.name;
  }

  /** Status when this object was created or last refreshed. */
  get status(): DeviceStatus {
    return this.#summary.status;
  }

  /** Everything known without further queries. */
  get summary(): DeviceSummary {
    return { ...this.#summary };
  }

  toJSON(): DeviceSummary {
    return this.summary;
  }

  /** Re-reads the status and properties from the device. */
  async refresh(signal?: AbortSignal): Promise<this> {
    const entry = (await this.#context.adb.devices(signal)).find((device) => device.serial === this.id);
    if (!entry) {
      this.#summary = { ...this.#summary, status: 'disconnected' };
      return this;
    }
    const aliases = this.#summary.alias ? { [this.#summary.alias]: this.id } : {};
    this.#summary = await describeDevice(this.#context.adb, entry, aliases, signal);
    return this;
  }

  /** Throws unless Android has finished booting. Being visible to ADB is not enough. */
  async assertReady(signal?: AbortSignal): Promise<void> {
    if (this.#summary.status === 'ready') return;
    const stage = await bootStage(this.#context.adb, this.id, signal);
    if (stage === 'ready') {
      this.#summary = { ...this.#summary, status: 'ready' };
      return;
    }
    const { status } = this.#summary;
    if (status === 'unauthorized') {
      throw new MacaronError('DEVICE_UNAUTHORIZED', `${this.name} has not authorised this computer.`, {
        suggestion: 'Unlock the device and accept the "Allow USB debugging" prompt.',
        details: { device: this.id },
      });
    }
    throw stage === 'connecting'
      ? new MacaronError('DEVICE_OFFLINE', `${this.name} is not reachable.`, {
          suggestion: `Wait for it with "macaron device wait --device ${this.id}", or reconnect it.`,
          details: { device: this.id, status },
        })
      : new MacaronError('DEVICE_NOT_READY', `${this.name} is still booting.`, {
          suggestion: `Wait for it with "macaron device wait --device ${this.id}".`,
          details: { device: this.id, stage },
        });
  }

  async info(options: { signal?: AbortSignal } = {}): Promise<DeviceInfo> {
    const { signal } = options;
    await this.refresh(signal);
    await this.assertReady(signal);
    const { adb } = this.#context;
    const shell = (command: string) => adb.shell(this.id, command, { signal, allowFailure: true });
    const [abis, fingerprint, battery, storage, size, density] = await Promise.all([
      shell('getprop ro.product.cpu.abilist'),
      shell('getprop ro.build.fingerprint'),
      shell('dumpsys battery'),
      shell('df -k /data'),
      shell('wm size'),
      shell('wm density'),
    ]);
    return {
      ...this.summary,
      abis: abis.trim().split(',').filter(Boolean),
      buildFingerprint: meaningful(fingerprint.trim()),
      battery: parseBattery(battery),
      storage: parseStorage(storage),
      screen: parseScreenSize(size, density),
    };
  }

  /** Waits until apps can be installed and launched. */
  async waitUntilReady(options: OperationOptions & { timeout?: number } = {}): Promise<this> {
    await waitForBoot(this.#context.adb, this.id, {
      ...options,
      operation: 'device.wait',
      onTimeout: (stage, timeout) =>
        new MacaronError('DEVICE_WAIT_TIMEOUT', `${this.name} was not ready within ${timeout / 1000}s.`, {
          suggestion: 'Allow more time with --timeout.',
          details: { device: this.id, stage },
        }),
    });
    return this.refresh(options.signal);
  }

  /** Restarts the device. With `wait`, returns once it is ready again. */
  async reboot(
    options: OperationOptions & {
      target?: 'system' | 'recovery' | 'bootloader';
      wait?: boolean;
      timeout?: number;
    } = {},
  ): Promise<void> {
    const { adb } = this.#context;
    const target = options.target === undefined || options.target === 'system' ? [] : [options.target];
    await adb.run(['reboot', ...target], { serial: this.id, signal: options.signal });
    this.#summary = { ...this.#summary, status: 'offline' };
    if (!options.wait || target.length > 0) return;
    // The old session answers for a few seconds more. Waiting for it to end avoids reporting it as ready.
    const deadline = performance.now() + 30_000;
    while (performance.now() < deadline) {
      const entry = (await adb.devices(options.signal)).find((device) => device.serial === this.id);
      if (entry?.state !== 'device') break;
      const booted = await adb
        .shell(this.id, 'getprop sys.boot_completed', { signal: options.signal, timeout: 5000 })
        .catch(() => '');
      if (booted.trim() !== '1') break;
      await sleep(250, options.signal);
    }
    await this.waitUntilReady(options);
  }

  /**
   * Runs a command in the device's shell and returns its output. Pass an array to have each argument quoted,
   * or a string to use shell syntax.
   */
  async shell(
    command: string | readonly string[],
    options: { signal?: AbortSignal; timeout?: number } = {},
  ): Promise<string> {
    return this.#context.adb.shell(this.id, command, options);
  }

  /** Opens an interactive shell, or runs a command, attached to the current terminal. */
  async attachShell(
    command: readonly string[] = [],
    options: { signal?: AbortSignal } = {},
  ): Promise<number> {
    return this.#context.adb.attach(['shell', ...command], { ...options, serial: this.id });
  }
}
