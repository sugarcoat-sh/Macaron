/** Puts the standalone `macaron` where Tauri looks for it. Build that first with `npm run standalone`. */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const suffix = process.platform === 'win32' ? '.exe' : '';
const target = /^host: (.*)$/m.exec(execFileSync('rustc', ['-vV'], { encoding: 'utf8' }))?.[1];
if (!target) throw new Error('rustc does not say which platform this is.');
const directory = resolve(import.meta.dirname, '../src-tauri/binaries');
mkdirSync(directory, { recursive: true });
copyFileSync(
  resolve(import.meta.dirname, `../../../build/standalone/macaron${suffix}`),
  join(directory, `macaron-${target}${suffix}`),
);
