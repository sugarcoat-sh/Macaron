import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, open, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Device, DeviceContext } from './device.ts';
import { MacaronError, throwIfAborted } from './errors.ts';
import { fileError } from './files.ts';
import type { Recording } from './models.ts';
import type { OperationOptions } from './progress.ts';
import { isDirectory, sleep } from './util.ts';

/** What Android's recorder allows, unless it knows that 0 means no limit. */
const DEFAULT_LIMIT_SECONDS = 180;
/** For writing the end of the file, which includes its index. */
const FINISH_TIMEOUT_MS = 30_000;

export interface RecordOptions extends OperationOptions {
  /** Stop after this many milliseconds. */
  duration?: number;
  /** Finishes the recording and keeps it, while `signal` throws it away. */
  until?: AbortSignal;
}

/**
 * How long the video in an MP4 file is, in milliseconds. Undefined if the file has no index, which is written last, so that
 * the recording cannot be played.
 */
export async function readMp4Duration(path: string): Promise<number | undefined> {
  const file = await open(path);
  const { size: end } = await file.stat();
  const read = async (length: number, position: number) => {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, position);
    return bytesRead === length ? buffer : undefined;
  };
  try {
    for (let position = 0; position < end; ) {
      const header = await read(8, position);
      if (!header) return undefined;
      let size = header.readUInt32BE(0);
      if (size === 1) size = Number((await read(8, position + 8))?.readBigUInt64BE() ?? 0);
      if (size < 8) return undefined;
      if (header.toString('latin1', 4) !== 'moov') {
        position += size;
        continue;
      }
      // The header of the movie comes first in it.
      const box = await read(Math.min(size - 8, 64), position + 8);
      if (!box || box.length < 40 || box.toString('latin1', 4, 8) !== 'mvhd') return undefined;
      const wide = box[8] === 1;
      const scale = box.readUInt32BE(wide ? 28 : 20);
      const duration = wide ? Number(box.readBigUInt64BE(32)) : box.readUInt32BE(24);
      return scale === 0 ? undefined : Math.round((duration / scale) * 1000);
    }
    return undefined;
  } finally {
    await file.close();
  }
}

const failed = (device: Device, reason: string) =>
  new MacaronError('SCREEN_CAPTURE_FAILED', `${device.name} could not record its screen: ${reason}`, {
    details: { device: device.id },
  });

/** Makes a directory for the unfinished file, next to where the finished one goes. */
async function prepare(path: string): Promise<string> {
  try {
    if (await isDirectory(path)) throw new Error('It is a directory.');
    await mkdir(dirname(path), { recursive: true });
    return await mkdtemp(join(dirname(path), '.macaron-'));
  } catch (error) {
    throw new MacaronError('FILE_WRITE_FAILED', `Could not write ${path}: ${(error as Error).message}`, {
      details: { path },
      cause: error,
    });
  }
}

/** Records with the recorder that is part of Android, and saves the result as an MP4 file. */
export async function record(
  device: Device,
  { adb, host }: DeviceContext,
  output: string,
  { duration, until, signal, onProgress }: RecordOptions = {},
): Promise<Recording> {
  const path = resolve(host.cwd, output);
  const report = (stage: string, message: string) =>
    onProgress?.({ operation: 'screen.record', stage, message, percent: null });
  throwIfAborted(until);
  await device.assertReady(signal);
  const help = await adb.shell(device.id, 'screenrecord --help 2>&1 || true', { signal });
  if (!help.includes('--time-limit')) throw failed(device, 'it has no recorder.');
  const unlimited = /remove the time limit/.test(help);
  const seconds = duration === undefined ? undefined : Math.max(1, Math.ceil(duration / 1000));
  if (seconds !== undefined && seconds > DEFAULT_LIMIT_SECONDS && !unlimited) {
    throw new MacaronError('INVALID_ARGUMENT', `${device.name} records at most three minutes at a time.`);
  }

  // Found out now rather than after minutes of recording.
  const directory = await prepare(path);
  const remote = `/data/local/tmp/macaron-${randomBytes(4).toString('hex')}.mp4`;
  const limit = seconds ?? (unlimited ? 0 : DEFAULT_LIMIT_SECONDS);
  const stop = until && signal ? AbortSignal.any([until, signal]) : (until ?? signal);
  let pid: string | undefined;
  const connection = new AbortController();
  let patience: NodeJS.Timeout | undefined;
  const interrupt = () => {
    if (!pid) return;
    // Without an answer, the recorder would go on for as long as the connection does.
    patience = setTimeout(() => connection.abort(), FINISH_TIMEOUT_MS);
    adb.shell(device.id, `kill -INT ${pid}`).catch(() => connection.abort());
  };
  stop?.addEventListener('abort', interrupt);
  try {
    const messages: string[] = [];
    try {
      // The shell becomes the recorder, so its process ID is that of the recorder.
      const command = `echo $$; exec screenrecord --time-limit ${limit} ${remote} 2>&1`;
      // Were Ctrl-C to end this connection, the recorder would get a second signal from that, and leave the file unfinished.
      const lines = adb.lines(device.id, ['shell', command], connection.signal, { shielded: true });
      for await (const line of lines) {
        if (pid !== undefined) {
          messages.push(line.trim());
        } else if (/^\d+\s*$/.test(line)) {
          pid = line.trim();
          report('recording', `Recording ${device.name}`);
          if (stop?.aborted) interrupt();
        }
      }
    } catch (error) {
      if (!stop?.aborted) throw messages.length > 0 ? failed(device, messages.join(' ')) : error;
    }
    throwIfAborted(signal);
    if (!pid) throw failed(device, 'the recorder did not start.');
    report('saving', 'Saving the recording');
    const running = `kill -0 ${pid} 2>/dev/null && echo running || true`;
    const deadline = Date.now() + FINISH_TIMEOUT_MS;
    while ((await adb.shell(device.id, running, { signal })).includes('running')) {
      if (Date.now() > deadline) throw failed(device, 'the recorder does not end.');
      await sleep(200, signal);
    }

    const nothing = failed(
      device,
      'nothing was recorded. Either it was stopped too soon, or nothing moved on the screen.',
    );
    const file = join(directory, 'recording.mp4');
    const copied = await adb.run(['pull', remote, file], {
      serial: device.id,
      signal,
      timeout: undefined,
      allowFailure: true,
    });
    if (copied.exitCode !== 0) {
      const error = fileError(`${copied.stderr}\n${copied.stdout.toString('utf8')}`, remote, 'read');
      if (error.code !== 'FILE_NOT_FOUND') throw error;
      throw nothing;
    }
    const durationMs = await readMp4Duration(file);
    if (durationMs === undefined)
      throw failed(device, 'the recording is incomplete. It may have been stopped too soon.');
    // A single picture, which no player shows.
    if (durationMs === 0) throw nothing;
    await rename(file, path);
    return { path, durationMs, bytes: (await stat(path)).size };
  } finally {
    stop?.removeEventListener('abort', interrupt);
    clearTimeout(patience);
    await adb.shell(device.id, `rm -f ${remote}`).catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
}
