import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { quoteForDevice } from './adb.ts';
import type { Device, DeviceContext } from './device.ts';
import { MacaronError } from './errors.ts';
import type { FileEntry, FileTransfer } from './models.ts';
import type { OperationOptions } from './progress.ts';
import { isDirectory, sleep } from './util.ts';

/** Shared storage: photos, downloads and documents, as opposed to the private files of apps. */
export const SHARED_STORAGE = '/sdcard';

/** Deleting any of these would wipe the user's data in one go. */
const PROTECTED = new Set([
  '/',
  '/sdcard',
  '/data',
  '/data/local',
  '/data/local/tmp',
  '/storage',
  '/storage/emulated',
  '/storage/emulated/0',
  '/storage/self',
  '/storage/self/primary',
  '/mnt/sdcard',
]);

const STAT_FORMAT = '%F|%s|%Y|%a|%U|%G|%N';
const STAT_LINE =
  /^((?:regular|directory|symbolic|character|block|fifo|socket|unknown)[a-z ]*)\|(\d+)\|(-?\d+)\|(\d+)\|([^|]*)\|([^|]*)\|(.*)$/;

const POLL_MS = 500;
const STORAGE_TIMEOUT_MS = 30_000;

/** Parses `stat -c "%F|%s|%Y|%a|%U|%G|%N"`, one entry per line unless a name itself contains line breaks. */
export function parseStat(output: string): FileEntry[] {
  const entries: { fields: string[]; name: string }[] = [];
  for (const line of output.replace(/\n$/, '').split('\n')) {
    const match = STAT_LINE.exec(line);
    if (match) entries.push({ fields: match.slice(1, 7), name: match[7] ?? '' });
    else if (entries.length > 0) (entries.at(-1) as { name: string }).name += `\n${line}`;
  }
  return entries.map(({ fields, name }) => {
    const [kind = '', size, modified, mode = '', owner = '', group = ''] = fields;
    const unquote = (text: string) => text.replace(/^['`"](.*)['"]$/s, '$1');
    const link = kind === 'symbolic link' ? /^(.*) -> (.*)$/s.exec(name) : null;
    const path = unquote(link?.[1] ?? name);
    return {
      name: posix.basename(path) || path,
      path,
      type: kind.startsWith('regular')
        ? 'file'
        : kind === 'directory'
          ? 'directory'
          : kind === 'symbolic link'
            ? 'symlink'
            : 'other',
      size: Number(size),
      modifiedAt: new Date(Number(modified) * 1000).toISOString(),
      mode,
      owner,
      group,
      target: link ? unquote(link[2] ?? '') : null,
    };
  });
}

/** Checks and normalises a path on the device. ADB would read a relative one as starting at `/`. */
export function devicePath(path: string): string {
  if (!path.startsWith('/') || path.includes('\0')) {
    throw new MacaronError('INVALID_ARGUMENT', `"${path}" is not an absolute path on the device.`, {
      suggestion: `Shared storage is at ${SHARED_STORAGE}, such as ${SHARED_STORAGE}/Download.`,
    });
  }
  const normal = posix.normalize(path);
  return normal.length > 1 ? normal.replace(/\/$/, '') : normal;
}

/** The path on the device in a message of `adb push`. */
const remoteName = (message: string) => /' to '(.*)': remote/s.exec(message)?.[1] ?? '';

/** Turns the message of a failed device command, or of `adb push` and `adb pull`, into a typed error. */
export function fileError(message: string, path: string, action: string): MacaronError {
  const details = { path, output: message.trim() };
  const text = `Could not ${action} ${path}`;
  if (/Operation not permitted/.test(message) && /["*:<>?\\|]/.test(path + remoteName(message))) {
    return new MacaronError('INVALID_ARGUMENT', `${text}: Android does not accept this file name.`, {
      suggestion: 'Names in shared storage may not contain any of " * : < > ? \\ |',
      details,
    });
  }
  if (/Permission denied|Operation not permitted|Read-only file system/i.test(message)) {
    return new MacaronError('PERMISSION_DENIED', `${text}: Android does not allow it.`, {
      suggestion: `Without root, ADB can use ${SHARED_STORAGE} and /data/local/tmp, but not the private files of apps.`,
      details,
    });
  }
  if (/No such file or directory|does not exist/i.test(message)) {
    return new MacaronError('FILE_NOT_FOUND', `${text}: it does not exist on the device.`, { details });
  }
  if (/File exists|Directory not empty/i.test(message)) {
    return new MacaronError('FILE_EXISTS', `${text}: it already exists.`, { details });
  }
  if (/No space left/i.test(message)) {
    return new MacaronError('FILE_WRITE_FAILED', `${text}: the device is full.`, { details });
  }
  const reason = message
    .trim()
    .split('\n')[0]
    ?.replace(/^(?:adb: )?(?:error: )?/, '');
  return new MacaronError('FILE_TRANSFER_FAILED', `${text}: ${reason || 'unknown reason'}`, { details });
}

interface LocalTree {
  files: number;
  bytes: number;
  /** Relative, using `/`. `adb push` leaves out empty ones, so they are created separately. */
  directories: string[];
}

async function measure(path: string): Promise<LocalTree> {
  const tree: LocalTree = { files: 0, bytes: 0, directories: [] };
  const visit = async (directory: string, relative: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const child = join(directory, entry.name);
      const name = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        tree.directories.push(name);
        await visit(child, name);
      } else if (entry.isFile()) {
        tree.files++;
        tree.bytes += (await lstat(child)).size;
      }
    }
  };
  await visit(path, '');
  return tree;
}

/** Files on the device, as far as ADB may access them without root. */
export class Files {
  readonly #device: Device;
  readonly #context: DeviceContext;

  constructor(device: Device, context: DeviceContext) {
    this.#device = device;
    this.#context = context;
  }

  async #run(
    command: string,
    signal?: AbortSignal,
  ): Promise<{ exitCode: number; output: string; error: string }> {
    const result = await this.#context.adb.run(['shell', command], {
      serial: this.#device.id,
      signal,
      allowFailure: true,
    });
    const text = (value: string) => value.replaceAll('\r\n', '\n');
    return {
      exitCode: result.exitCode,
      output: text(result.stdout.toString('utf8')),
      error: text(result.stderr),
    };
  }

  /** Shared storage appears some seconds after Android reports that it has booted. */
  async #prepare(paths: readonly string[], signal?: AbortSignal): Promise<void> {
    await this.#device.assertReady(signal);
    if (!paths.some((path) => /^\/(?:sdcard|storage\/(?:self|emulated))(?:\/|$)/.test(path))) return;
    const deadline = performance.now() + STORAGE_TIMEOUT_MS;
    while ((await this.#run(`[ -d ${SHARED_STORAGE}/ ]`, signal)).exitCode !== 0) {
      if (performance.now() > deadline) {
        throw new MacaronError(
          'DEVICE_NOT_READY',
          `The shared storage of ${this.#device.name} is not available.`,
          {
            suggestion: 'It is locked until the device has been unlocked once after starting.',
            details: { device: this.#device.id },
          },
        );
      }
      await sleep(POLL_MS, signal);
    }
  }

  async #stat(path: string, signal?: AbortSignal): Promise<FileEntry | undefined> {
    const { output, error } = await this.#run(`stat -c '${STAT_FORMAT}' ${quoteForDevice(path)}`, signal);
    const [entry] = parseStat(output);
    if (entry) return entry;
    if (/No such file/.test(error)) return undefined;
    throw fileError(error, path, 'read');
  }

  /** Whether a path is a directory, or a link to one. */
  async #isDirectory(path: string, signal?: AbortSignal): Promise<boolean> {
    return (await this.#run(`[ -d ${quoteForDevice(path)} ]`, signal)).exitCode === 0;
  }

  /** Contents of a directory: directories first, then by name. */
  async list(path = SHARED_STORAGE, options: { signal?: AbortSignal } = {}): Promise<FileEntry[]> {
    const { signal } = options;
    const directory = devicePath(path);
    await this.#prepare([directory], signal);
    // The slash makes find look inside when the path is a link, as /sdcard is.
    const start = quoteForDevice(directory === '/' ? '/' : `${directory}/`);
    const { output, error } = await this.#run(
      `find ${start} -mindepth 1 -maxdepth 1 -exec stat -c '${STAT_FORMAT}' {} +`,
      signal,
    );
    const entries = parseStat(output);
    // Entries that may not be read are left out, which is no reason to fail the rest.
    if (entries.length === 0 && error.trim() !== '') {
      if (/Not a directory/.test(error)) {
        throw new MacaronError('INVALID_ARGUMENT', `${directory} is not a directory.`, {
          details: { path: directory },
        });
      }
      throw fileError(error, directory, 'list');
    }
    const rank = (entry: FileEntry) => (entry.type === 'directory' ? 0 : 1);
    return entries.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  }

  async info(path: string, options: { signal?: AbortSignal } = {}): Promise<FileEntry> {
    const target = devicePath(path);
    await this.#prepare([target], options.signal);
    const entry = await this.#stat(target, options.signal);
    if (entry) return entry;
    throw fileError('No such file or directory', target, 'read');
  }

  /**
   * Copies a file or directory to the device. As with `cp`, it goes inside `remote` if that is an existing
   * directory. A single file replaces the old one only once it has arrived completely.
   */
  async push(
    local: string,
    remote: string = `${SHARED_STORAGE}/Download/`,
    options: OperationOptions = {},
  ): Promise<FileTransfer> {
    const { signal } = options;
    const source = resolve(this.#context.host.cwd, local);
    const info = await stat(source).catch(() => undefined);
    if (!info || !(info.isFile() || info.isDirectory())) {
      throw new MacaronError('FILE_NOT_FOUND', `${source} is not a file or directory.`, {
        details: { path: source },
      });
    }
    const wanted = devicePath(remote);
    await this.#prepare([wanted], signal);
    const inside = remote.endsWith('/') || (await this.#isDirectory(wanted, signal));
    const target = inside ? posix.join(wanted, basename(source)) : wanted;
    const report = (percent: number | null) =>
      options.onProgress?.({
        operation: 'file.push',
        stage: 'copying',
        message: `Copying ${basename(source)}`,
        percent,
      });
    report(null);

    if (info.isDirectory()) {
      const tree = await measure(source);
      const directories = [target, ...tree.directories.map((name) => posix.join(target, name))];
      // Long command lines are cut off, so create them in groups.
      for (let index = 0; index < directories.length; index += 100) {
        await this.mkdir(directories.slice(index, index + 100), { signal });
      }
      // The trailing dot copies the contents. join() would drop it.
      await this.#transfer(['push', `${source}/.`, `${target}/`], target, 'write', signal);
      return { source, target, files: tree.files, bytes: tree.bytes };
    }

    if (await this.#isDirectory(target, signal)) {
      throw new MacaronError('FILE_EXISTS', `${target} is a directory.`, { details: { path: target } });
    }
    const partial = posix.join(posix.dirname(target), `.macaron-${randomBytes(4).toString('hex')}.partial`);
    const watcher = this.#watch(
      async () => (await this.#stat(partial, signal))?.size ?? 0,
      info.size,
      report,
      options,
    );
    try {
      await this.#transfer(['push', source, partial], target, 'write', signal);
      watcher.stop();
      const moved = await this.#run(`mv -f ${quoteForDevice(partial)} ${quoteForDevice(target)}`, signal);
      if (moved.exitCode !== 0) throw fileError(moved.error, target, 'write');
    } catch (error) {
      watcher.stop();
      // Not passing the signal: this has to happen even though the copy was cancelled.
      await this.#run(`rm -f ${quoteForDevice(partial)}`).catch(() => {});
      throw error;
    }
    return { source, target, files: 1, bytes: info.size };
  }

  /**
   * Copies a file or directory from the device. As with `cp`, it goes inside `local` if that is an existing
   * directory. A single file replaces the old one only once it has arrived completely.
   */
  async pull(remote: string, local = '.', options: OperationOptions = {}): Promise<FileTransfer> {
    const { signal } = options;
    const source = devicePath(remote);
    await this.#prepare([source], signal);
    const entry = await this.info(source, { signal });
    const directory = await this.#isDirectory(source, signal);
    const wanted = resolve(this.#context.host.cwd, local);
    const inside = /[\\/]$/.test(local) || (await isDirectory(wanted));
    const target = inside ? join(wanted, entry.name === '/' ? 'root' : entry.name) : wanted;
    const report = (percent: number | null) =>
      options.onProgress?.({
        operation: 'file.pull',
        stage: 'copying',
        message: `Copying ${entry.name}`,
        percent,
      });
    report(null);
    await mkdir(directory ? target : dirname(target), { recursive: true });

    if (directory) {
      await this.#transfer(['pull', `${source}/.`, target], source, 'read', signal);
      const tree = await measure(target);
      return { source, target, files: tree.files, bytes: tree.bytes };
    }
    if (await isDirectory(target)) {
      throw new MacaronError('FILE_EXISTS', `${target} is a directory.`, { details: { path: target } });
    }
    const partial = join(dirname(target), `.macaron-${randomBytes(4).toString('hex')}.partial`);
    const size = async () => (await stat(partial).catch(() => undefined))?.size ?? 0;
    const watcher = this.#watch(size, entry.type === 'symlink' ? 0 : entry.size, report, options);
    try {
      await this.#transfer(['pull', source, partial], source, 'read', signal);
      const bytes = await size();
      await rename(partial, target);
      return { source, target, files: 1, bytes };
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    } finally {
      watcher.stop();
    }
  }

  /** `adb` shows progress only on a terminal, so look at how much has arrived instead. */
  #watch(
    received: () => Promise<number>,
    total: number,
    report: (percent: number) => void,
    options: OperationOptions,
  ): { stop(): void } {
    let stopped = !options.onProgress || total === 0;
    void (async () => {
      while (!stopped) {
        await sleep(POLL_MS, options.signal);
        const percent = Math.min(100, Math.floor(((await received()) / total) * 100));
        if (!stopped) report(percent);
      }
      // Progress is a courtesy. The transfer reports what goes wrong.
    })().catch(() => {});
    return {
      stop: () => {
        stopped = true;
      },
    };
  }

  async #transfer(
    args: readonly string[],
    path: string,
    action: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const result = await this.#context.adb.run(args, {
      serial: this.#device.id,
      signal,
      timeout: undefined,
      allowFailure: true,
    });
    if (result.exitCode === 0) return;
    // A summary line that looks like success follows even when a file could not be copied.
    const output = `${result.stderr}\n${result.stdout.toString('utf8')}`;
    const line = output.split(/\r?\n/).find((text) => /error|failed/i.test(text)) ?? output;
    throw fileError(line, path, action);
  }

  /** Deletes a file, or with `recursive` a directory and everything in it. */
  async delete(
    path: string,
    options: { recursive?: boolean; signal?: AbortSignal } = {},
  ): Promise<FileEntry> {
    const { signal } = options;
    const target = devicePath(path);
    if (PROTECTED.has(target)) {
      throw new MacaronError('INVALID_ARGUMENT', `Macaron does not delete ${target} itself.`, {
        suggestion: 'Name something inside it.',
        details: { path: target },
      });
    }
    const entry = await this.info(target, { signal });
    if (entry.type === 'directory' && !options.recursive) {
      throw new MacaronError('INVALID_ARGUMENT', `${target} is a directory.`, {
        suggestion: 'Pass --recursive to delete it with everything in it.',
        details: { path: target },
      });
    }
    const flags = options.recursive ? '-rf' : '-f';
    const result = await this.#run(`rm ${flags} ${quoteForDevice(target)}`, signal);
    if (result.exitCode !== 0) throw fileError(result.error, target, 'delete');
    return entry;
  }

  /** Creates directories, including missing parents. Existing ones are left as they are. */
  async mkdir(path: string | readonly string[], options: { signal?: AbortSignal } = {}): Promise<string[]> {
    const paths = (typeof path === 'string' ? [path] : path).map(devicePath);
    await this.#prepare(paths, options.signal);
    const result = await this.#run(`mkdir -p ${paths.map(quoteForDevice).join(' ')}`, options.signal);
    if (result.exitCode !== 0) throw fileError(result.error, paths[0] ?? '', 'create');
    return paths;
  }

  /** Moves or renames. As with `mv`, it goes inside `to` if that is an existing directory. */
  async move(
    from: string,
    to: string,
    options: { overwrite?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ source: string; target: string }> {
    const { signal } = options;
    const source = devicePath(from);
    const wanted = devicePath(to);
    await this.#prepare([source, wanted], signal);
    if (PROTECTED.has(source)) {
      throw new MacaronError('INVALID_ARGUMENT', `Macaron does not move ${source} itself.`);
    }
    await this.info(source, { signal });
    const inside = to.endsWith('/') || (await this.#isDirectory(wanted, signal));
    const target = inside ? posix.join(wanted, posix.basename(source)) : wanted;
    const existing = await this.#stat(target, signal);
    if (existing && (!options.overwrite || existing.type === 'directory')) {
      throw new MacaronError('FILE_EXISTS', `${target} already exists on the device.`, {
        suggestion:
          existing.type === 'directory'
            ? 'Delete it first, or choose another name.'
            : 'Pass --overwrite to replace it.',
        details: { path: target },
      });
    }
    const result = await this.#run(`mv -f ${quoteForDevice(source)} ${quoteForDevice(target)}`, signal);
    if (result.exitCode !== 0) throw fileError(result.error, target, 'write');
    return { source, target };
  }
}
