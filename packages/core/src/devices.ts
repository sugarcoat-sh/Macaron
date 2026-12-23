import type { AdbDevice } from './adb.ts';
import { ALIAS_PATTERN, type Config } from './config.ts';
import { Device, type DeviceContext, describeDevice } from './device.ts';
import { MacaronError } from './errors.ts';
import type { DeviceEvent, DeviceSummary } from './models.ts';
import type { OperationOptions } from './progress.ts';
import { DEFAULT_BOOT_TIMEOUT_MS } from './readiness.ts';
import { sleep } from './util.ts';

const ADDRESS = /^[\w.-]+:\d{1,5}$|^\[[0-9a-fA-F:%\w]+\]:\d{1,5}$/;

function assertAddress(address: string): void {
  if (ADDRESS.test(address)) return;
  throw new MacaronError('INVALID_ARGUMENT', `"${address}" is not a valid address.`, {
    suggestion: 'Use host:port as shown under Wireless debugging on the device, such as 192.168.1.20:37099.',
  });
}

/** Finds devices matching an alias, serial, virtual device name or display name, most specific first. */
export function matchDevices(
  reference: string,
  devices: readonly DeviceSummary[],
  aliases: Record<string, string>,
): DeviceSummary[] {
  const target = aliases[reference];
  if (target !== undefined) {
    return devices.filter((device) => device.id === target || `avd:${device.avd}` === target);
  }
  const wanted = reference.toLowerCase();
  for (const matches of [
    (device: DeviceSummary) => device.id === reference,
    (device: DeviceSummary) => device.avd === reference,
    (device: DeviceSummary) =>
      [device.avd, device.name, device.model].some((name) => name?.toLowerCase() === wanted),
  ]) {
    const found = devices.filter(matches);
    if (found.length > 0) return found;
  }
  return [];
}

export class Devices {
  readonly #context: DeviceContext;
  readonly #config: Config;

  constructor(context: DeviceContext, config: Config) {
    this.#context = context;
    this.#config = config;
  }

  async #describe(entries: readonly AdbDevice[], signal?: AbortSignal): Promise<DeviceSummary[]> {
    const aliases = await this.#config.aliases();
    return Promise.all(entries.map((entry) => describeDevice(this.#context.adb, entry, aliases, signal)));
  }

  /** Every device ADB can see, whatever its status. */
  async list(options: { signal?: AbortSignal } = {}): Promise<Device[]> {
    const summaries = await this.#describe(await this.#context.adb.devices(options.signal), options.signal);
    return summaries.map((summary) => new Device(this.#context, summary));
  }

  /** Looks up a device by alias, serial, virtual device name or model. */
  async get(reference: string, options: { signal?: AbortSignal } = {}): Promise<Device> {
    const devices = await this.list(options);
    const matches = matchDevices(
      reference,
      devices.map((device) => device.summary),
      await this.#config.aliases(),
    );
    const [match] = matches;
    if (match && matches.length === 1) return devices.find((device) => device.id === match.id) as Device;
    if (match) {
      throw new MacaronError('MULTIPLE_DEVICES', `"${reference}" matches several devices.`, {
        suggestion: 'Use the device id instead.',
        details: { devices: matches.map((device) => device.id) },
      });
    }
    throw new MacaronError('DEVICE_NOT_FOUND', `No connected device matches "${reference}".`, {
      suggestion: 'Run "macaron device list" to see connected devices. An emulator has to be started first.',
      details: { reference, devices: devices.map((device) => device.id) },
    });
  }

  /**
   * Picks the device to act on: the given reference, then the configured default, then the only one connected.
   * With several connected and nothing configured this fails rather than guessing.
   */
  async select(reference?: string, options: { signal?: AbortSignal } = {}): Promise<Device> {
    const chosen = reference ?? (await this.#config.get('device'))?.value;
    if (chosen !== undefined) return this.get(chosen, options);
    const devices = await this.list(options);
    const [only] = devices;
    if (!only) {
      throw new MacaronError('NO_DEVICES', 'No Android device is connected.', {
        suggestion: 'Connect a device with USB debugging enabled, or run "macaron emulator start".',
      });
    }
    if (devices.length > 1) {
      throw new MacaronError('MULTIPLE_DEVICES', 'Multiple Android devices are connected.', {
        suggestion: 'Specify a target using --device, or set a default with "macaron device use".',
        details: { devices: devices.map((device) => device.id) },
      });
    }
    return only;
  }

  /** Waits for a device that `select` would find, whatever its state. Returns how much of the time is left. */
  async waitUntilConnected(
    reference?: string,
    options: OperationOptions & { timeout?: number } = {},
  ): Promise<number> {
    const { signal, onProgress, timeout = DEFAULT_BOOT_TIMEOUT_MS } = options;
    const deadline = performance.now() + timeout;
    for (let reported = false; ; reported = true) {
      try {
        await this.select(reference, { signal });
      } catch (error) {
        const code = error instanceof MacaronError ? error.code : undefined;
        if (code === 'DEVICE_NOT_FOUND' || code === 'NO_DEVICES') {
          const remaining = deadline - performance.now();
          const name = reference ?? (await this.#config.get('device'))?.value ?? 'a device';
          if (remaining <= 0) {
            throw new MacaronError(
              'DEVICE_WAIT_TIMEOUT',
              `Waited ${timeout / 1000}s for ${name} to connect.`,
              {
                suggestion:
                  'See what is connected with "macaron device list", or allow more time with --timeout.',
                cause: error,
              },
            );
          }
          if (!reported)
            onProgress?.({
              operation: 'device.wait',
              stage: 'connecting',
              message: `Waiting for ${name} to connect`,
              percent: null,
            });
          await sleep(Math.min(1000, remaining), signal);
          continue;
        }
        // Several match. It is up to `select` to say so.
        if (code !== 'MULTIPLE_DEVICES') throw error;
      }
      return Math.max(0, deadline - performance.now());
    }
  }

  /** Makes a connected device the default and returns the reference that was stored. */
  async use(
    reference: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ device: Device; stored: string }> {
    const device = await this.get(reference, options);
    const stored = device.summary.alias ?? device.summary.avd ?? device.id;
    await this.#config.set('device', stored);
    return { device, stored };
  }

  /** Gives a device a memorable name. Emulators are remembered by name, as their serials change. */
  async alias(alias: string, reference: string, options: { signal?: AbortSignal } = {}): Promise<Device> {
    if (!ALIAS_PATTERN.test(alias)) {
      throw new MacaronError('INVALID_ARGUMENT', `"${alias}" is not a valid alias.`, {
        suggestion: 'Use letters, digits, dashes and underscores, starting with a letter or digit.',
      });
    }
    const device = await this.get(reference, options);
    const { avd, id } = device.summary;
    await this.#config.set(`aliases.${alias}`, avd === null ? id : `avd:${avd}`);
    return this.get(alias, options);
  }

  async removeAlias(alias: string): Promise<void> {
    if (!Object.hasOwn(await this.#config.aliases(), alias)) {
      throw new MacaronError('INVALID_ARGUMENT', `There is no alias named "${alias}".`);
    }
    await this.#config.set(`aliases.${alias}`, undefined);
  }

  /** Connects to a device over the network. */
  async connect(address: string, options: { signal?: AbortSignal } = {}): Promise<Device> {
    assertAddress(address);
    const result = await this.#context.adb.run(['connect', address], { ...options, allowFailure: true });
    const output = `${result.stdout.toString('utf8')}${result.stderr}`.trim();
    // adb exits with 0 even when the connection was refused.
    if (!/^(already )?connected to/m.test(output)) {
      throw new MacaronError('DEVICE_CONNECTION_FAILED', `Could not connect to ${address}.`, {
        suggestion:
          'Check that Wireless debugging is on and that both are on the same network. New devices need "macaron device pair" first.',
        details: { address, output },
      });
    }
    return this.get(address, options);
  }

  async disconnect(address: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    const result = await this.#context.adb.run(['disconnect', address], { ...options, allowFailure: true });
    if (result.exitCode === 0) return;
    throw new MacaronError('DEVICE_NOT_FOUND', `${address} is not connected over the network.`, {
      details: { address, output: `${result.stdout.toString('utf8')}${result.stderr}`.trim() },
    });
  }

  /** Pairs with a device showing a wireless debugging code. The code is sent over stdin, not as an argument. */
  async pair(address: string, code: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    assertAddress(address);
    if (!/^\d{6}$/.test(code))
      throw new MacaronError('INVALID_ARGUMENT', 'The pairing code must have six digits.');
    const result = await this.#context.adb.run(['pair', address], {
      ...options,
      input: `${code}\n`,
      allowFailure: true,
    });
    const output = `${result.stdout.toString('utf8')}${result.stderr}`;
    if (/Successfully paired/.test(output)) return;
    throw new MacaronError('DEVICE_CONNECTION_FAILED', `Could not pair with ${address}.`, {
      suggestion: 'Use the address and code from "Pair device with pairing code". Both change every time.',
      details: { address },
    });
  }

  /** Yields an event when a device connects, disconnects or changes, starting with those already connected. */
  async *watch(options: { signal?: AbortSignal } = {}): AsyncGenerator<DeviceEvent, void, void> {
    const stop = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
    const updates = this.#context.adb.track(signal);
    const known = new Map<string, DeviceSummary>();
    let entries: AdbDevice[] = [];
    let next = updates.next();
    try {
      for (;;) {
        // ADB does not announce the end of a boot, so check on devices that are still starting.
        const booting = [...known.values()].some((device) => device.status === 'booting');
        const update = booting ? await Promise.race([next, sleep(2000, signal)]) : await next;
        if (update) {
          if (update.done) return;
          entries = update.value;
          next = updates.next();
        }
        const current = await this.#describe(entries, signal);
        for (const device of current) {
          const previous = known.get(device.id);
          known.set(device.id, device);
          if (!previous) yield { type: 'connected', device };
          else if (JSON.stringify(previous) !== JSON.stringify(device)) yield { type: 'changed', device };
        }
        for (const [id, device] of known) {
          if (current.some((entry) => entry.id === id)) continue;
          known.delete(id);
          yield { type: 'disconnected', device: { ...device, status: 'disconnected' } };
        }
      }
    } finally {
      next.catch(() => {});
      stop.abort();
    }
  }
}
