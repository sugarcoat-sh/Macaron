import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { lockOwner } from '../../src/lock.ts';
import { temporaryDirectory } from '../support.ts';

describe('lockOwner', () => {
  const lock = (content: string) => join(temporaryDirectory({ lock: content }), 'lock');

  it('recognises running, finished and missing owners', async () => {
    expect(await lockOwner(lock(`${process.pid} `))).toBe('running');
    expect(await lockOwner(lock(String(spawnSync(process.execPath, ['--version']).pid)))).toBe('none');
    expect(await lockOwner(lock(''))).toBe('none');
    expect(await lockOwner('/nonexistent/lock')).toBe('none');
  });

  it.runIf(process.platform === 'linux')(
    'recognises a process that ended but was never collected',
    async () => {
      // The shell starts a child, then turns into sleep, which never collects it. The child has to outlast the
      // shell, or that would.
      const parent = spawn('/bin/sh', ['-c', 'sleep 0.3 & echo $!; exec sleep 30'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      onTestFinished(() => void parent.kill());
      const pid = await new Promise<string>((resolve) =>
        parent.stdout.once('data', (data) => resolve(String(data).trim())),
      );
      await expect.poll(() => lockOwner(lock(pid)), { timeout: 5000 }).toBe('defunct');
    },
  );
});
