/** Runs the built CLI in its non-interactive JSON mode, for the scripts that test it with real tools. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cpSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

export const bin = resolve(import.meta.dirname, '../packages/cli/dist/bin.js');

// biome-ignore lint/suspicious/noExplicitAny: the scripts check the parts of the output they use.
export type Output = any;

export function macaron(...args: string[]): Promise<Output> {
  const started = performance.now();
  return new Promise((done, reject) => {
    execFile(
      process.execPath,
      [bin, '--json', '--non-interactive', ...args],
      { maxBuffer: 1 << 28 },
      (error, stdout, stderr) => {
        const seconds = ((performance.now() - started) / 1000).toFixed(1);
        console.log(
          `${(error ? 'error' : 'ok').padEnd(5)}${seconds.padStart(6)}s  macaron ${args.join(' ')}`,
        );
        try {
          const output = JSON.parse(stdout);
          // An exit code of 0 and "success" must always agree.
          assert.equal(output.success, error === null);
          done(output);
        } catch {
          reject(new Error(`macaron ${args.join(' ')}: ${stdout}${stderr}`));
        }
      },
    );
  });
}

export async function ok(...args: string[]): Promise<Output> {
  const output = await macaron(...args);
  assert.equal(output.success, true, JSON.stringify(output.error));
  return output;
}

/** Copies the Gradle project in e2e/gradle-app, so that several of these scripts can run at once. */
export function copyGradleApp(work: string): string {
  const project = join(work, 'gradle-app');
  cpSync(resolve(import.meta.dirname, '../e2e/gradle-app'), project, {
    recursive: true,
    filter: (path) => !/^(?:build|\.gradle)$/.test(basename(path)),
  });
  return project;
}
