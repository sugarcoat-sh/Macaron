#!/usr/bin/env node
import { main } from './program.ts';

/** People press Ctrl-C twice out of habit. Only what comes later than this is impatience. */
const SAME_PRESS_MS = 1000;

const controller = new AbortController();
let cancelledAt = 0;

function cancel(): void {
  if (!controller.signal.aborted) {
    cancelledAt = performance.now();
    controller.abort();
    return;
  }
  // The user does not want to wait for a clean stop.
  if (performance.now() - cancelledAt > SAME_PRESS_MS) process.exit(130);
}
process.on('SIGINT', cancel);
process.on('SIGTERM', cancel);

// The reader went away, as in `macaron logs | head`. There is nobody left to report anything to.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EPIPE') throw error;
  process.exit(0);
});

// Setting exitCode instead of calling process.exit() lets pending output reach a pipe first. No top-level await:
// Node.js 24 only accepts CommonJS in single executable applications.
void main(process.argv.slice(2), { signal: controller.signal }).then((exitCode) => {
  process.exitCode = exitCode;
});
