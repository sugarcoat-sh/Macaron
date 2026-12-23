import type { Device, DeviceContext } from './device.ts';
import { MacaronError } from './errors.ts';
import type { PortRule } from './models.ts';

/** A TCP port, or any other address ADB can connect: `localabstract:name`, `jdwp:1234` and so on. */
export type Endpoint = number | string;

const SOCKET =
  /^(?:tcp:\d+|local(?:abstract|reserved|filesystem)?:[^\s]+|dev:[^\s]+|dev-raw:[^\s]+|jdwp:\d+|vsock:\d+(?::\d+)?|acceptfd:\d+)$/;

/** Turns `3000`, `"3000"` or `localabstract:name` into the form ADB takes. */
export function parseEndpoint(endpoint: Endpoint): string {
  const text = String(endpoint).trim();
  const value = /^\d+$/.test(text) ? `tcp:${text}` : text;
  const port = /^tcp:(\d+)$/.exec(value)?.[1];
  if (SOCKET.test(value) && (port === undefined || Number(port) <= 65_535)) return value;
  throw new MacaronError('INVALID_ARGUMENT', `"${endpoint}" is not a port or socket address.`, {
    suggestion: 'Use a port from 1 to 65535, or an address such as localabstract:chrome_devtools_remote.',
  });
}

/** Parses `adb forward --list`, which covers all devices. Each line is: serial, computer, device. */
export function parseForwards(output: string, serial?: string): PortRule[] {
  return output.split(/\r?\n/).flatMap((line) => {
    // Serials found over Wi-Fi can contain spaces, endpoints cannot.
    const match = /^(.+) (\S+) (\S+)$/.exec(line.trim());
    if (!match?.[2] || !match[3] || (serial !== undefined && match[1] !== serial)) return [];
    return [{ direction: 'forward' as const, computer: match[2], device: match[3] }];
  });
}

/** Parses `adb reverse --list`. Each line is: an internal transport name, device, computer. */
export function parseReverses(output: string): PortRule[] {
  return output.split(/\r?\n/).flatMap((line) => {
    const match = /^(.+) (\S+) (\S+)$/.exec(line.trim());
    if (!match?.[2] || !match[3]) return [];
    return [{ direction: 'reverse' as const, computer: match[3], device: match[2] }];
  });
}

/** Port forwarding between this computer and the device. Rules last until the device disconnects. */
export class Network {
  readonly #device: Device;
  readonly #context: DeviceContext;

  constructor(device: Device, context: DeviceContext) {
    this.#device = device;
    this.#context = context;
  }

  async #adb(args: readonly string[], signal?: AbortSignal) {
    const result = await this.#context.adb.run(args, {
      serial: this.#device.id,
      signal,
      allowFailure: true,
    });
    return { exitCode: result.exitCode, output: result.stdout.toString('utf8'), error: result.stderr };
  }

  async #assertConnected(signal?: AbortSignal): Promise<void> {
    await this.#device.assertReady(signal);
  }

  async #add(
    direction: PortRule['direction'],
    listen: string,
    target: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const { exitCode, output, error } = await this.#adb([direction, listen, target], signal);
    if (exitCode === 0) {
      // For port 0 ADB picks a free one and prints it.
      const port = /^\d+$/.exec(output.trim())?.[0];
      return listen === 'tcp:0' && port ? `tcp:${port}` : listen;
    }
    const where = direction === 'forward' ? 'this computer' : 'the device';
    const reason = error.trim().replace(/^adb: (?:error: )?/, '');
    throw new MacaronError('PORT_UNAVAILABLE', `Could not listen on ${listen} on ${where}: ${reason}`, {
      suggestion: /Permission denied/.test(reason)
        ? 'Ports below 1024 need special rights. Use a higher one.'
        : 'Another program may be using it. Use another port, or 0 to have a free one picked.',
      details: { direction, listen, target, output: error.trim() },
    });
  }

  /** Makes a port on the device reachable at a port on this computer. */
  async forward(
    computer: Endpoint,
    device: Endpoint = computer,
    options: { signal?: AbortSignal } = {},
  ): Promise<PortRule> {
    await this.#assertConnected(options.signal);
    const listen = parseEndpoint(computer);
    const target = parseEndpoint(device);
    const all = await this.#adb(['forward', '--list'], options.signal);
    const mine = parseForwards(all.output, this.#device.id);
    const taken = parseForwards(all.output).find((rule) => rule.computer === listen);
    // ADB would silently take the port away from the other device.
    if (taken && !mine.some((rule) => rule.computer === listen)) {
      throw new MacaronError('PORT_UNAVAILABLE', `${listen} already forwards to another device.`, {
        suggestion: 'Remove that rule first, or use another port.',
        details: { listen },
      });
    }
    return {
      direction: 'forward',
      computer: await this.#add('forward', listen, target, options.signal),
      device: target,
    };
  }

  /** Makes a port on this computer reachable at a port on the device, such as that of a development server. */
  async reverse(
    device: Endpoint,
    computer: Endpoint = device,
    options: { signal?: AbortSignal } = {},
  ): Promise<PortRule> {
    await this.#assertConnected(options.signal);
    const target = parseEndpoint(computer);
    return {
      direction: 'reverse',
      device: await this.#add('reverse', parseEndpoint(device), target, options.signal),
      computer: target,
    };
  }

  /** Every rule of this device. */
  async list(options: { signal?: AbortSignal } = {}): Promise<PortRule[]> {
    await this.#assertConnected(options.signal);
    const [forward, reverse] = await Promise.all([
      this.#adb(['forward', '--list'], options.signal),
      this.#adb(['reverse', '--list'], options.signal),
    ]);
    return [...parseForwards(forward.output, this.#device.id), ...parseReverses(reverse.output)];
  }

  /** Removes the rule that listens on an endpoint: on this computer for forward, on the device for reverse. */
  async remove(
    direction: PortRule['direction'],
    listen: Endpoint,
    options: { signal?: AbortSignal } = {},
  ): Promise<PortRule> {
    const endpoint = parseEndpoint(listen);
    const rules = await this.list(options);
    const rule = rules.find(
      (entry) =>
        entry.direction === direction &&
        (direction === 'forward' ? entry.computer : entry.device) === endpoint,
    );
    if (!rule) {
      throw new MacaronError('PORT_RULE_NOT_FOUND', `There is no ${direction} rule for ${endpoint}.`, {
        suggestion: 'Run "macaron network list" to see the rules in place.',
        details: { direction, listen: endpoint },
      });
    }
    await this.#remove(rule, options.signal);
    return rule;
  }

  /** Removes every rule of this device. Those of other devices stay. */
  async removeAll(options: { signal?: AbortSignal } = {}): Promise<PortRule[]> {
    const rules = await this.list(options);
    for (const rule of rules) await this.#remove(rule, options.signal);
    return rules;
  }

  async #remove(rule: PortRule, signal?: AbortSignal): Promise<void> {
    const listen = rule.direction === 'forward' ? rule.computer : rule.device;
    const { exitCode, error } = await this.#adb([rule.direction, '--remove', listen], signal);
    // Gone already is as good as removed.
    if (exitCode !== 0 && !/not found/.test(error)) {
      throw new MacaronError('TOOL_FAILED', error.trim(), { details: { tool: 'adb', exitCode } });
    }
  }
}
