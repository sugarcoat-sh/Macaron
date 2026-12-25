import { resolve } from 'node:path';
import type { Device, DeviceContext } from './device.ts';
import { MacaronError } from './errors.ts';
import type { Recording, Screenshot } from './models.ts';
import { type RecordOptions, record } from './recording.ts';
import type { MirrorOptions } from './scrcpy.ts';
import { type ScreenEvent, type ScreenStreamOptions, streamScreen } from './screen-stream.ts';
import { writeFileAtomic } from './util.ts';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_END = Buffer.from('IEND', 'latin1');

/**
 * Extracts the image from `screencap -p` output. Devices with several displays print a warning first, and a
 * connection lost halfway leaves the end of the file missing.
 */
export function extractPng(output: Buffer): { data: Buffer; width: number; height: number } | undefined {
  const start = output.indexOf(PNG_SIGNATURE);
  if (start === -1) return undefined;
  const data = output.subarray(start);
  if (data.length < 33 || data.indexOf(PNG_END, data.length - 12) === -1) return undefined;
  return { data, width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

export function parseScreenSize(size: string, density: string) {
  const dimensions = /Override size: (\d+)x(\d+)/.exec(size) ?? /Physical size: (\d+)x(\d+)/.exec(size);
  if (!dimensions) return null;
  const dpi = /Override density: (\d+)/.exec(density) ?? /Physical density: (\d+)/.exec(density);
  return {
    width: Number(dimensions[1]),
    height: Number(dimensions[2]),
    density: dpi ? Number(dpi[1]) : null,
  };
}

export class Screen {
  readonly #device: Device;
  readonly #context: DeviceContext;

  constructor(device: Device, context: DeviceContext) {
    this.#device = device;
    this.#context = context;
  }

  /** Takes a screenshot and returns it as PNG data. */
  async screenshot(
    options: { signal?: AbortSignal } = {},
  ): Promise<{ data: Buffer; width: number; height: number }> {
    await this.#device.assertReady(options.signal);
    // exec-out, unlike shell, leaves binary output untouched.
    const result = await this.#context.adb.run(['exec-out', 'screencap', '-p'], {
      serial: this.#device.id,
      signal: options.signal,
    });
    const image = extractPng(result.stdout);
    if (image) return image;
    throw new MacaronError(
      'SCREEN_CAPTURE_FAILED',
      `${this.#device.name} did not return a complete screenshot.`,
      {
        details: {
          device: this.#device.id,
          receivedBytes: result.stdout.length,
          stderr: result.stderr.trim(),
        },
      },
    );
  }

  /** Takes a screenshot and saves it as a PNG file, replacing any file already there. */
  async capture(file: string, options: { signal?: AbortSignal } = {}): Promise<Screenshot> {
    const path = resolve(this.#context.host.cwd, file);
    const { data, width, height } = await this.screenshot(options);
    try {
      await writeFileAtomic(path, data);
    } catch (error) {
      throw new MacaronError('FILE_WRITE_FAILED', `Could not write ${path}: ${(error as Error).message}`, {
        details: { path },
        cause: error,
      });
    }
    return { path, width, height, bytes: data.length };
  }

  /** Shows the screen live, as video. Runs until stopped. */
  stream(options: ScreenStreamOptions = {}): AsyncGenerator<ScreenEvent, void, void> {
    return streamScreen(this.#device, this.#context, options);
  }

  /** Records the screen to an MP4 file, replacing any file already there. Without sound. */
  async record(file: string, options: RecordOptions = {}): Promise<Recording> {
    return record(this.#device, this.#context, file, options);
  }

  /** Shows the screen in a window of scrcpy, and returns once that is closed. */
  async mirror(options: MirrorOptions = {}): Promise<void> {
    await this.#context.scrcpy.mirror(this.#device, options);
  }
}
