import { spawn } from 'node:child_process';
import { isSea } from 'node:sea';
import type { Program } from '@sugarcoat.sh/macaron-core';
import { VERSION } from './version.ts';

/** The first argument of a process that only looks for a newer version. Not a command, as nobody types it. */
export const LOOK_FOR_UPDATE = '__look-for-update';

export function thisProgram(): Program {
  const standalone = isSea();
  return { version: VERSION, standalone, file: standalone ? process.execPath : (process.argv[1] ?? '') };
}

/** Looks for a newer version in a process of its own, which nobody waits for. */
export function lookForUpdate(env: NodeJS.ProcessEnv): void {
  const { standalone, file } = thisProgram();
  const child = spawn(process.execPath, [...(standalone ? [] : [file]), LOOK_FOR_UPDATE], {
    detached: true,
    env,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', () => {});
  child.unref();
}
