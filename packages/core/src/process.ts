import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { MacaronError, throwIfAborted } from './errors.ts';

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Milliseconds before the process is killed and OPERATION_TIMEOUT is thrown. */
  timeout?: number;
  /** Written to stdin, which is then closed. Use this for secrets: it never appears in errors or logs. */
  input?: string;
  /** Passed on to stdin as it comes, by `stream`. */
  feed?: Readable;
  /** Receives stdout as it arrives, in addition to it being collected. */
  onOutput?: (chunk: string) => void;
  /** The same for stderr. */
  onErrorOutput?: (chunk: string) => void;
  /** Keeps Ctrl-C in the terminal from reaching it, for a process that is ended in another way. */
  shielded?: boolean;
}

export interface RunResult {
  exitCode: number;
  stdout: Buffer;
  stderr: string;
}

export interface DetachedProcess {
  pid: number;
  /** Set once the process has exited. */
  readonly exit: { code: number | null } | undefined;
  /** Lets Node exit while the process keeps running. */
  release(): void;
  kill(): Promise<void>;
}

/** Starts subprocesses. Arguments are always passed as an array and never go through a shell. */
export interface ProcessRunner {
  run(file: string, args: readonly string[], options?: RunOptions): Promise<RunResult>;
  /** Yields stdout as it is produced. Leaving the loop, or aborting, kills the process. */
  stream(file: string, args: readonly string[], options?: RunOptions): AsyncGenerator<Buffer, void, void>;
  /** Runs with this process's own terminal attached. */
  attach(file: string, args: readonly string[], options?: RunOptions): Promise<number>;
  /** Starts a process that outlives this one, writing its output to `logFile`. */
  detach(
    file: string,
    args: readonly string[],
    options: { logFile: string; env?: NodeJS.ProcessEnv },
  ): Promise<DetachedProcess>;
}

interface SpawnTarget {
  file: string;
  args: string[];
  options: SpawnOptions;
}

/**
 * Windows cannot start `.bat` files (avdmanager, sdkmanager) without `cmd.exe`, which reparses the command
 * line. Rather than attempting to escape every metacharacter, reject arguments that contain any.
 */
export function spawnTarget(file: string, args: readonly string[], platform: NodeJS.Platform): SpawnTarget {
  if (platform !== 'win32' || !/\.(bat|cmd)$/i.test(file)) return { file, args: [...args], options: {} };
  for (const argument of args) {
    if (/["%!^&|<>\r\n]/.test(argument)) {
      throw new MacaronError('INVALID_ARGUMENT', `"${argument}" contains characters not allowed on Windows.`);
    }
  }
  const quoted = [file, ...args].map((part) => `"${part}"`).join(' ');
  return {
    file: 'cmd.exe',
    args: ['/d', '/s', '/c', `"${quoted}"`],
    options: { windowsVerbatimArguments: true },
  };
}

const KILL_GRACE_MS = 2000;
/** Emulators flush their disk images when asked to stop, so give them longer. */
const DETACHED_KILL_GRACE_MS = 15_000;

function terminate(child: ChildProcess, graceMs = KILL_GRACE_MS): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid !== undefined) {
    // child.kill() would only end cmd.exe and leave the tool it started running.
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on(
      'error',
      () => child.kill(),
    );
    return;
  }
  child.kill('SIGTERM');
  const force = setTimeout(() => child.kill('SIGKILL'), graceMs);
  child.once('exit', () => clearTimeout(force));
}

function spawnError(file: string, error: NodeJS.ErrnoException): MacaronError {
  if (error.code === 'ENOENT') {
    return new MacaronError('TOOL_NOT_FOUND', `Could not find ${file}.`, { cause: error });
  }
  if (error.code === 'EACCES') {
    return new MacaronError('PERMISSION_DENIED', `Not allowed to run ${file}.`, { cause: error });
  }
  return new MacaronError('TOOL_FAILED', `Could not start ${file}: ${error.message}`, { cause: error });
}

/** Combines the caller's signal with a timeout that reports itself as OPERATION_TIMEOUT. */
function withTimeout(file: string, options: RunOptions): { signal?: AbortSignal; dispose(): void } {
  if (options.timeout === undefined) return { signal: options.signal, dispose: () => {} };
  const controller = new AbortController();
  const { timeout } = options;
  const timer = setTimeout(() => {
    const seconds = Math.round(timeout / 100) / 10;
    controller.abort(new MacaronError('OPERATION_TIMEOUT', `${file} did not finish within ${seconds}s.`));
  }, timeout);
  return {
    signal: options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal,
    dispose: () => clearTimeout(timer),
  };
}

export class NodeProcessRunner implements ProcessRunner {
  async run(file: string, args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
    throwIfAborted(options.signal);
    const { signal, dispose } = withTimeout(file, options);
    const target = spawnTarget(file, args, process.platform);
    const child = spawn(target.file, target.args, {
      ...target.options,
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const decoder = new StringDecoder('utf8');
    child.stdout.on('data', (chunk: Buffer) => {
      stdout.push(chunk);
      options.onOutput?.(decoder.write(chunk));
    });
    const errorDecoder = new StringDecoder('utf8');
    child.stderr.on('data', (chunk: Buffer) => {
      stderr.push(chunk);
      options.onErrorOutput?.(errorDecoder.write(chunk));
    });
    // A tool that exits without reading its input is not an error.
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
    const onAbort = () => terminate(child);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const exitCode = await new Promise<number>((resolve, reject) => {
        child.once('error', (error) => reject(spawnError(file, error)));
        child.once('close', (code) => resolve(code ?? -1));
      });
      throwIfAborted(signal);
      return { exitCode, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString('utf8') };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      dispose();
    }
  }

  async *stream(
    file: string,
    args: readonly string[],
    options: RunOptions = {},
  ): AsyncGenerator<Buffer, void, void> {
    throwIfAborted(options.signal);
    const { signal, dispose } = withTimeout(file, options);
    const target = spawnTarget(file, args, process.platform);
    const child = spawn(target.file, target.args, {
      ...target.options,
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: options.shielded,
      windowsHide: true,
    });
    child.stdin.on('error', () => {});
    if (options.feed) options.feed.pipe(child.stdin);
    else child.stdin.end();
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-8192);
    });
    const closed = new Promise<number>((resolve, reject) => {
      child.once('error', (error) => reject(spawnError(file, error)));
      child.once('close', (code) => resolve(code ?? -1));
    });
    closed.catch(() => {});
    const onAbort = () => {
      terminate(child);
      child.stdout.destroy();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      try {
        // Reading through the async iterator applies backpressure, so a slow consumer never grows a buffer.
        for await (const chunk of child.stdout) yield chunk as Buffer;
      } catch (error) {
        throwIfAborted(signal);
        throw error;
      }
      throwIfAborted(signal);
      const exitCode = await closed;
      if (exitCode !== 0) {
        throw new MacaronError('TOOL_FAILED', stderr.trim() || `${file} exited with code ${exitCode}.`, {
          details: { exitCode, stderr: stderr.trim() },
        });
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      dispose();
      terminate(child);
    }
  }

  async attach(file: string, args: readonly string[], options: RunOptions = {}): Promise<number> {
    throwIfAborted(options.signal);
    const target = spawnTarget(file, args, process.platform);
    const child = spawn(target.file, target.args, {
      ...target.options,
      cwd: options.cwd,
      env: options.env,
      stdio: 'inherit',
    });
    const onAbort = () => terminate(child);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await new Promise<number>((resolve, reject) => {
        child.once('error', (error) => reject(spawnError(file, error)));
        child.once('close', (code) => resolve(code ?? 1));
      });
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  async detach(
    file: string,
    args: readonly string[],
    options: { logFile: string; env?: NodeJS.ProcessEnv },
  ): Promise<DetachedProcess> {
    await mkdir(dirname(options.logFile), { recursive: true });
    const log = await open(options.logFile, 'w', 0o600);
    try {
      const child = spawn(file, [...args], {
        env: options.env,
        detached: true,
        stdio: ['ignore', log.fd, log.fd],
        windowsHide: true,
      });
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', (error) => reject(spawnError(file, error)));
      });
      let exit: { code: number | null } | undefined;
      child.once('exit', (code) => {
        exit = { code };
      });
      return {
        pid: child.pid ?? -1,
        get exit() {
          return exit;
        },
        release: () => child.unref(),
        kill: async () => {
          if (exit) return;
          const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
          terminate(child, DETACHED_KILL_GRACE_MS);
          await exited;
        },
      };
    } finally {
      await log.close();
    }
  }
}

/** Splits a byte stream into lines, handling multi-byte characters and lines cut between chunks. */
export async function* splitLines(chunks: AsyncIterable<Buffer>): AsyncGenerator<string, void, void> {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  for await (const chunk of chunks) {
    const lines = (pending + decoder.write(chunk)).split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) yield line.endsWith('\r') ? line.slice(0, -1) : line;
  }
  pending += decoder.end();
  if (pending !== '') yield pending;
}
