import type { AdbDevice } from './adb.ts';
import { ALIAS_PATTERN, type Config } from './config.ts';
import { Device, type DeviceContext, describeDevice, isDiscovered } from './device.ts';
import { MacaronError, throwIfAborted } from './errors.ts';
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

/**
 * A paired phone is often connected over Wi-Fi twice: by address, and because ADB found it on the network by itself. Leaves one
 * of them, preferably one that is known already, so that it does not change while it is in use.
 */
export function mergeConnections(
  devices: readonly DeviceSummary[],
  known: ReadonlySet<string> = new Set(),
): DeviceSummary[] {
  const rank = ({ id, status, alias }: DeviceSummary) =>
    (status === 'ready' ? 8 : 0) +
    (known.has(id) ? 4 : 0) +
    (alias === null ? 0 : 2) +
    (isDiscovered(id) ? 1 : 0);
  return devices.filter(
    (device, index) =>
      device.connection !== 'wifi' ||
      device.serial === null ||
      !devices.some(
        (other, position) =>
          other !== device &&
          other.connection === 'wifi' &&
          other.serial === device.serial &&
          (rank(other) > rank(device) || (rank(other) === rank(device) && position < index)),
      ),
  );
}

/** Finds the address at which a device waits for connections, in the output of `adb mdns services`. */
export function findService(output: string, name: string | undefined, host: string): string | undefined {
  for (const line of output.split(/\r?\n/)) {
    const match = /^(.+?)\s+_adb-tls-connect\._tcp\.?\s+(\S+:\d+)/.exec(line);
    if (match?.[2] && (name === undefined ? match[2].startsWith(`${host}:`) : match[1] === name))
      return match[2];
  }
  return undefined;
}

/** How long to wait after pairing for ADB to find the device on the network and connect to it. */
const DISCOVERY_MS = 8000;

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

  async #connections(signal?: AbortSignal): Promise<DeviceSummary[]> {
    return this.#describe(await this.#context.adb.devices(signal), signal);
  }

  /** Every device ADB can see, whatever its status. One that is connected over Wi-Fi twice is listed once. */
  async list(options: { signal?: AbortSignal } = {}): Promise<Device[]> {
    const summaries = mergeConnections(await this.#connections(options.signal));
    return summaries.map((summary) => new Device(this.#context, summary));
  }

  /** Looks up a device by alias, serial, virtual device name or model. */
  async get(reference: string, options: { signal?: AbortSignal } = {}): Promise<Device> {
    const connections = await this.#connections(options.signal);
    const devices = mergeConnections(connections);
    const aliases = await this.#config.aliases();
    let matches = matchDevices(reference, devices, aliases);
    // Its other connection works as well, when it is asked for.
    if (matches.length === 0) matches = matchDevices(reference, connections, aliases);
    const [match] = matches;
    if (match && matches.length === 1) return new Device(this.#context, match);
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

  /** The device as it is listed, which can be through another connection. */
  async #listed(device: Device, signal?: AbortSignal): Promise<Device> {
    const { serial } = device.summary;
    if (serial === null) return device;
    const listed = await this.list({ signal });
    return listed.find(({ summary }) => summary.connection === 'wifi' && summary.serial === serial) ?? device;
  }

  /** Connects to a device over the network. */
  async connect(address: string, options: { signal?: AbortSignal } = {}): Promise<Device> {
    assertAddress(address);
    const { adb } = this.#context;
    const result = await adb.run(['connect', address], { ...options, allowFailure: true });
    const output = `${result.stdout.toString('utf8')}${result.stderr}`.trim();
    // adb exits with 0 even when the connection was refused.
    const connected = /^(already )?connected to/m.exec(output);
    if (!connected) {
      throw new MacaronError('DEVICE_CONNECTION_FAILED', `Could not connect to ${address}.`, {
        suggestion:
          'Check that Wireless debugging is on and that both are on the same network. New devices need "macaron device pair" first.',
        details: { address, output },
      });
    }
    const device = await this.get(address, options);
    const listed = await this.#listed(device, options.signal);
    // ADB had connected to it by itself. Two connections would only make other tools ask which one is meant.
    if (listed.id !== device.id && listed.status === 'ready' && !connected[1]) {
      await adb.run(['disconnect', address], { ...options, allowFailure: true });
    }
    return listed;
  }

  /**
   * Ends every connection to a device over the network. `reconnects` tells that ADB had found it by itself, and will connect
   * to it again for as long as they are paired and wireless debugging is turned on.
   */
  async disconnect(
    address: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ reconnects: boolean }> {
    const connections = (await this.#connections(options.signal)).filter(
      ({ connection }) => connection === 'wifi',
    );
    const serial = connections.find(({ id }) => id === address)?.serial;
    const others = connections.filter(
      (entry) => serial != null && entry.id !== address && entry.serial === serial,
    );
    const ids = [address, ...others.map(({ id }) => id)];
    for (const id of ids) {
      const result = await this.#context.adb.run(['disconnect', id], { ...options, allowFailure: true });
      if (result.exitCode === 0) continue;
      throw new MacaronError('DEVICE_NOT_FOUND', `${id} is not connected over the network.`, {
        details: { address: id, output: `${result.stdout.toString('utf8')}${result.stderr}`.trim() },
      });
    }
    return { reconnects: ids.some(isDiscovered) };
  }

  /**
   * Pairs with a device showing a wireless debugging code. The code is sent over stdin, not as an argument. Returns the device if
   * it could be found on the network, in which case it is connected as well. Otherwise it takes `connect` with its other address.
   */
  async pair(address: string, code: string, options: OperationOptions = {}): Promise<Device | undefined> {
    const { signal, onProgress } = options;
    const { adb } = this.#context;
    assertAddress(address);
    if (!/^\d{6}$/.test(code))
      throw new MacaronError('INVALID_ARGUMENT', 'The pairing code must have six digits.');
    const result = await adb.run(['pair', address], { signal, input: `${code}\n`, allowFailure: true });
    const output = `${result.stdout.toString('utf8')}${result.stderr}`;
    if (!/Successfully paired/.test(output)) {
      throw new MacaronError('DEVICE_CONNECTION_FAILED', `Could not pair with ${address}.`, {
        suggestion: 'Use the address and code from "Pair device with pairing code". Both change every time.',
        details: { address },
      });
    }
    onProgress?.({ operation: 'device.pair', stage: 'connecting', message: 'Connecting', percent: null });
    const name = /\[guid=(.+?)\]/.exec(output)?.[1];
    const host = address.replace(/:\d+$/, '');
    const started = performance.now();
    let refused = false;
    while (performance.now() - started < DISCOVERY_MS) {
      // Connecting before ADB does so by itself would leave two connections.
      const found = (await adb.devices(signal)).find(
        ({ serial, state }) =>
          state === 'device' &&
          (name === undefined ? serial.startsWith(`${host}:`) : serial.startsWith(`${name}.`)),
      );
      if (found) return this.#listed(await this.get(found.serial, { signal }), signal);
      if (!refused && performance.now() - started > DISCOVERY_MS / 2) {
        const services = await adb.run(['mdns', 'services'], { signal, allowFailure: true });
        const service = findService(services.stdout.toString('utf8'), name, host);
        try {
          if (service) return await this.connect(service, { signal });
        } catch (error) {
          throwIfAborted(signal);
          if (!(error instanceof MacaronError)) throw error;
          refused = true;
        }
      }
      await sleep(300, signal);
    }
    return undefined;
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
        const current = mergeConnections(await this.#describe(entries, signal), new Set(known.keys()));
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
