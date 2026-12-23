import { randomBytes } from 'node:crypto';
import { link, mkdir, rename, rm, writeFile } from 'node:fs/promises';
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
  const pid = Number.parseInt((await readTextIfExists(file)) ?? '', 10);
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
    try {
      await writeFile(file, `${process.pid}\n`, { flag: 'wx' });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if ((await lockOwner(file)) !== 'running') {
      // A lock is empty for a moment after being created. Look again before calling it abandoned.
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

/** Removes an abandoned lock, unless another process has replaced it with its own in the meantime. */
async function discard(file: string): Promise<void> {
  const moved = `${file}.${randomBytes(4).toString('hex')}`;
  try {
    await rename(file, moved);
  } catch {
    return;
  }
  if ((await lockOwner(moved)) === 'running') await link(moved, file).catch(() => {});
  await rm(moved, { force: true });
}
