import { assertPackageName, parsePackageList } from './apps.ts';
import type { Device, DeviceContext } from './device.ts';
import { MacaronError } from './errors.ts';
import { LOG_LEVELS, type LogEntry, type LogLevel } from './models.ts';

const PRIORITY: Record<string, LogLevel> = {
  V: 'verbose',
  D: 'debug',
  I: 'info',
  W: 'warning',
  E: 'error',
  F: 'fatal',
  A: 'fatal',
};

/** Matches `logcat -v threadtime -v epoch -v uid`: seconds, uid, pid, tid, priority, tag, message. */
const LINE = /^\s*(\d+)\.(\d+)\s+(?:(\S+?):?\s+)?(\d+)\s+(\d+)\s+([VDIWEFA])\s(.*?)\s*: (.*)$/;

export function parseLogLine(line: string): LogEntry | undefined {
  // logcat drops the trailing space of an empty message on some versions.
  const match = LINE.exec(line.endsWith(':') ? `${line} ` : line);
  if (!match) return undefined;
  const [, seconds, fraction = '0', uid, pid, tid, priority = 'I', tag = '', message = ''] = match;
  const milliseconds = Number(seconds) * 1000 + Number(fraction.slice(0, 3).padEnd(3, '0'));
  return {
    timestamp: new Date(milliseconds).toISOString(),
    level: PRIORITY[priority] ?? 'info',
    tag,
    pid: Number(pid),
    tid: Number(tid),
    uid: uid ?? null,
    message,
  };
}

export interface LogOptions {
  /** Only entries written by this app. Keeps working when the app restarts. */
  app?: string;
  /** Lowest severity to include. */
  level?: LogLevel;
  tag?: string;
  pid?: number;
  /** Case-insensitive text to look for in the message. */
  search?: string;
  /** Only entries newer than this many milliseconds. */
  since?: number;
  signal?: AbortSignal;
}

export interface LogStreamOptions extends LogOptions {
  /** Keep waiting for new entries once existing ones have been read. Defaults to true. */
  follow?: boolean;
}

/** Whether a uid column (`10123`, `u0_a123` or `system`) belongs to one of the given names. */
function matchesUid(entry: LogEntry, uids: ReadonlySet<string>): boolean {
  return entry.uid !== null && uids.has(entry.uid);
}

export class Logs {
  readonly #device: Device;
  readonly #context: DeviceContext;

  constructor(device: Device, context: DeviceContext) {
    this.#device = device;
    this.#context = context;
  }

  /** The numeric uid of an app and the name logcat may print for it. */
  async #appUids(name: string, signal?: AbortSignal): Promise<ReadonlySet<string>> {
    assertPackageName(name);
    const { adb } = this.#context;
    await this.#device.assertReady(signal);
    const packages = parsePackageList(
      await adb.shell(this.#device.id, ['pm', 'list', 'packages', '-U', name], { signal }),
    );
    const uid = packages.find((entry) => entry.package === name)?.uid;
    if (uid === undefined || uid === null) {
      throw new MacaronError('APP_NOT_FOUND', `${name} is not installed on ${this.#device.name}.`, {
        suggestion: 'Run "macaron app list" to see installed apps.',
        details: { package: name, device: this.#device.id },
      });
    }
    const label = (
      await adb.shell(this.#device.id, ['id', '-nu', String(uid)], { signal, allowFailure: true })
    ).trim();
    return new Set([String(uid), ...(/^\w+$/.test(label) ? [label] : [])]);
  }

  /**
   * Yields log entries as they arrive, starting with those still held by the device. Nothing is buffered:
   * a slow consumer slows down logcat instead.
   */
  async *stream(options: LogStreamOptions = {}): AsyncGenerator<LogEntry, void, void> {
    const { signal, follow = true } = options;
    const uids = options.app === undefined ? undefined : await this.#appUids(options.app, signal);
    const args = ['logcat', '-v', 'threadtime', '-v', 'epoch', '-v', 'uid'];
    if (options.since !== undefined) {
      // Measured on the device's clock, which can differ from this computer's.
      const now = Number((await this.#context.adb.shell(this.#device.id, 'date +%s', { signal })).trim());
      args.push('-T', `${(now - options.since / 1000).toFixed(3)}`);
    }
    if (!follow) args.push('-d');
    if (options.pid !== undefined) args.push(`--pid=${options.pid}`);
    const minimum = LOG_LEVELS.indexOf(options.level ?? 'verbose');
    // Filter on the device where possible, to transfer less. Always passing a filter also keeps an
    // ANDROID_LOG_TAGS variable on this computer from hiding entries.
    const priority = 'VDIWEF'[minimum];
    const { tag } = options;
    if (tag !== undefined && /^[\w.-]+$/.test(tag)) args.push(`${tag}:${priority}`, '*:S');
    else args.push(`*:${priority}`);
    const search = options.search?.toLowerCase();
    for await (const line of this.#context.adb.lines(this.#device.id, args, signal)) {
      const entry = parseLogLine(line);
      if (!entry) continue;
      if (LOG_LEVELS.indexOf(entry.level) < minimum) continue;
      if (options.tag !== undefined && entry.tag !== options.tag) continue;
      if (search !== undefined && !entry.message.toLowerCase().includes(search)) continue;
      if (uids && !matchesUid(entry, uids)) continue;
      yield entry;
    }
    if (follow) {
      throw new MacaronError('DEVICE_OFFLINE', `${this.#device.name} stopped sending logs.`, {
        suggestion: 'The device was probably disconnected.',
        details: { device: this.#device.id },
      });
    }
  }

  /** Existing entries, oldest first. Keeps the newest `limit` and says whether older ones were dropped. */
  async list(
    options: LogOptions & { limit?: number } = {},
  ): Promise<{ entries: LogEntry[]; truncated: boolean }> {
    const limit = options.limit ?? Number.POSITIVE_INFINITY;
    let entries: LogEntry[] = [];
    let truncated = false;
    for await (const entry of this.stream({ ...options, follow: false })) {
      entries.push(entry);
      if (entries.length > limit * 2) {
        entries = entries.slice(-limit);
        truncated = true;
      }
    }
    if (entries.length > limit) {
      entries = entries.slice(-limit);
      truncated = true;
    }
    return { entries, truncated };
  }
}
