import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { MacaronError, throwIfAborted } from './errors.ts';
import type { OperationOptions } from './progress.ts';
import { sleep } from './util.ts';

export interface Checksum {
  /** Google publishes only SHA-1 for the command-line tools. Everything else has SHA-256. */
  algorithm: 'sha1' | 'sha256';
  value: string;
}

export interface DownloadRequest {
  url: string;
  checksum: Checksum;
  /** What is being downloaded, for progress and error messages. */
  name: string;
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const ATTEMPTS = 4;
/** A connection that delivers nothing for this long is treated as lost. */
const STALL_MS = 30_000;

async function hashFile(file: string, algorithm: string): Promise<string> {
  const hash = createHash(algorithm);
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

/** Gives up on a request once nothing has arrived for a while, however long the whole download takes. */
function stallGuard(signal: AbortSignal | undefined) {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error('the connection stalled')), STALL_MS);
  };
  alive();
  return {
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    alive,
    dispose: () => clearTimeout(timer),
  };
}

function reasonOf(error: unknown, signal: AbortSignal): string {
  if (signal.aborted && signal.reason instanceof Error) return signal.reason.message;
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? error.cause.message : error.message;
}

/** Downloads small documents such as package indexes. */
export async function fetchText(
  fetcher: Fetch,
  url: string,
  options: { signal?: AbortSignal } = {},
): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const guard = stallGuard(options.signal);
    try {
      const response = await fetcher(url, { signal: guard.signal });
      if (response.ok) return await response.text();
      // Asking again does not help when the server understood the request and has nothing to give.
      if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) {
        attempt = ATTEMPTS;
      }
      throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      throwIfAborted(options.signal);
      if (attempt >= ATTEMPTS) {
        throw new MacaronError(
          'DOWNLOAD_FAILED',
          `Could not download ${url}: ${reasonOf(error, guard.signal)}.`,
          {
            suggestion: 'Check your network connection. Behind a proxy, set HTTPS_PROXY.',
            details: { url },
            cause: error,
          },
        );
      }
    } finally {
      guard.dispose();
    }
    await sleep(500 * 2 ** (attempt - 1), options.signal);
  }
}

/**
 * Downloads a file and verifies its checksum. An interrupted download is kept next to the target and continued
 * the next time. The target only ever appears complete and verified.
 */
export async function download(
  fetcher: Fetch,
  request: DownloadRequest,
  target: string,
  operation: string,
  options: OperationOptions = {},
): Promise<string> {
  const { url, checksum, name } = request;
  const { signal } = options;
  const expected = checksum.value.toLowerCase();
  if ((await hashFile(target, checksum.algorithm).catch(() => undefined)) === expected) return target;
  await mkdir(dirname(target), { recursive: true });
  const partial = `${target}.partial`;
  const report = (percent: number | null) =>
    options.onProgress?.({ operation, stage: 'downloading', message: `Downloading ${name}`, percent });

  let restarted = false;
  for (let failures = 0; ; ) {
    throwIfAborted(signal);
    const have = (await stat(partial).catch(() => undefined))?.size ?? 0;
    const guard = stallGuard(signal);
    try {
      const response = await fetcher(url, {
        signal: guard.signal,
        // A compressed response would neither match the checksum nor have byte positions to continue from.
        headers: { 'accept-encoding': 'identity', ...(have > 0 ? { range: `bytes=${have}-` } : {}) },
      });
      // 416: there is nothing after what we already have.
      const complete = have > 0 && response.status === 416;
      if (complete) await response.body?.cancel();
      else {
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
        if (response.url !== '' && new URL(response.url).protocol !== new URL(url).protocol) {
          throw new Error(`redirected to ${response.url}`);
        }
        // A server may ignore the range and send everything again.
        const resumed = response.status === 206;
        let received = resumed ? have : 0;
        const length = Number(response.headers.get('content-length')) || 0;
        const total = length > 0 ? received + length : null;
        const progress = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            guard.alive();
            received += chunk.length;
            report(total === null ? null : Math.min(100, Math.floor((received / total) * 100)));
            done(null, chunk);
          },
        });
        const body = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
        await pipeline(body, progress, createWriteStream(partial, { flags: resumed ? 'a' : 'w' }), {
          signal: guard.signal,
        });
      }
    } catch (error) {
      throwIfAborted(signal);
      if ((error as NodeJS.ErrnoException).code === 'ENOSPC') {
        throw new MacaronError('FILE_WRITE_FAILED', `The disk is full. Could not save ${name}.`, {
          details: { path: partial },
          cause: error,
        });
      }
      // Only count attempts that got nowhere, so that a slow and flaky connection still gets there.
      const size = (await stat(partial).catch(() => undefined))?.size ?? 0;
      failures = size > have ? 1 : failures + 1;
      if (failures >= ATTEMPTS) {
        throw new MacaronError(
          'DOWNLOAD_FAILED',
          `Could not download ${name}: ${reasonOf(error, guard.signal)}.`,
          {
            suggestion:
              'Check your network connection. Behind a proxy, set HTTPS_PROXY. Trying again continues where it stopped.',
            details: { url, received: size },
            cause: error,
          },
        );
      }
      await sleep(500 * 2 ** (failures - 1), signal);
      continue;
    } finally {
      guard.dispose();
    }

    options.onProgress?.({ operation, stage: 'verifying', message: `Verifying ${name}`, percent: null });
    const actual = await hashFile(partial, checksum.algorithm);
    if (actual === expected) break;
    await rm(partial, { force: true });
    // The start may have come from an older version of the file. Starting over settles it.
    if (have > 0 && !restarted) {
      restarted = true;
      continue;
    }
    throw new MacaronError('CHECKSUM_MISMATCH', `${name} does not match its published checksum.`, {
      suggestion: 'The download was changed on the way. Try again, or try another network.',
      details: { url, algorithm: checksum.algorithm, expected, actual },
    });
  }
  await rename(partial, target);
  return target;
}
