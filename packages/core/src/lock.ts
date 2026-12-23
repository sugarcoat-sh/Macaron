import { randomBytes } from 'node:crypto';
import { link, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { throwIfAborted } from './errors.ts';
import { readTextIfExists, sleep } from './util.ts';

/**
 * Whether the process whose id is in a lock file still exists. Lock files can be left behind, so their presence
 * alone says nothing.
 *
 * `defunct` is a process that has ended but was never collected by its parent, which is common in containers
 * without an init process. The Android emulator mistakes it for a running one and refuses to start.
 */
export async function lockOwner(file: string): Promise<'none' | 'running' | 'defunct'> {
  return stateOf((await readTextIfExists(file)) ?? '');
}

async function stateOf(content: string): Promise<'none' | 'running' | 'defunct'> {
  const pid = Number.parseInt(content, 10);
  if (!(pid > 0)) return 'none';
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'none' : 'running';
  }
  // Format: pid (name) state ... The name can itself contain parentheses.
  const status = process.platform === 'linux' ? await readTextIfExists(`/proc/${pid}/stat`) : undefined;
  return status !== undefined && /^\) [ZX]/.test(status.slice(status.lastIndexOf(')')))
    ? 'defunct'
    : 'running';
}

export interface LockOptions {
  signal?: AbortSignal;
  /** Called once if another process holds the lock. */
  onWait?: () => void;
}

/** Runs `action` while no other Macaron process holds the same lock. A lock left by a crash is taken over. */
export async function withLock<T>(
  file: string,
  action: () => Promise<T>,
  options: LockOptions = {},
): Promise<T> {
  await mkdir(dirname(file), { recursive: true });
  let waited = false;
  for (;;) {
    throwIfAborted(options.signal);
    if (await claim(file)) break;
    if ((await lockOwner(file)) !== 'running') {
      // Without links, a lock is empty for a moment after being created. Look again before calling it abandoned.
      await sleep(100, options.signal);
      if ((await lockOwner(file)) !== 'running') await discard(file);
      continue;
    }
    if (!waited) options.onWait?.();
    waited = true;
    await sleep(250, options.signal);
  }
  try {
    return await action();
  } finally {
    await rm(file, { force: true });
  }
}

/** Creates a file that names this process, unless there is one already. */
async function claim(file: string): Promise<boolean> {
  // Written elsewhere first, so that nobody ever sees it empty.
  const complete = `${file}.${randomBytes(4).toString('hex')}`;
  await writeFile(complete, `${process.pid}\n`);
  try {
    await link(complete, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    // Some file systems have no links.
    return writeFile(file, `${process.pid}\n`, { flag: 'wx' }).then(
      () => true,
      (reason) => {
        if ((reason as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw reason;
      },
    );
  } finally {
    await rm(complete, { force: true });
  }
}

/** Longer than discarding a lock ever takes. */
const DISCARD_TIMEOUT_MS = 10_000;

/**
 * Removes an abandoned lock. Only one process may do so at a time. Otherwise, one could find it abandoned, and by the time it
 * removes it, remove the lock of a process that was faster.
 */
async function discard(file: string): Promise<void> {
  const guard = `${file}.discard`;
  if (!(await claim(guard))) {
    const age = Date.now() - ((await stat(guard).catch(() => undefined))?.mtimeMs ?? Date.now());
    if (age > DISCARD_TIMEOUT_MS) await rm(guard, { force: true });
    return;
  }
  try {
    // One that is gone was not abandoned, but given back. Someone else may be taking it right now.
    const content = await readTextIfExists(file);
    if (content !== undefined && (await stateOf(content)) !== 'running') await rm(file, { force: true });
  } finally {
    await rm(guard, { force: true });
  }
}
