import type { Device, DeviceContext } from './device.ts';
import { MacaronError, throwIfAborted } from './errors.ts';
import { BrokenVideo, type Picture, splitPictures } from './h264.ts';
import { sleep } from './util.ts';

/** What the screen is like, sent first and whenever it changes. Positions of taps are in this size. */
export interface ScreenState {
  type: 'screen';
  /** Nothing is sent while the screen is off. */
  on: boolean;
  width: number;
  height: number;
}

export interface ScreenPicture extends Picture {
  type: 'picture';
}

export type ScreenEvent = ScreenState | ScreenPicture;

export interface ScreenStreamOptions {
  signal?: AbortSignal;
  /** Pixels along the shorter side. Less is faster. */
  size?: number;
}

const DEFAULT_SIZE = 720;
const BIT_RATE = 8_000_000;
/** How long after its last byte a picture counts as complete. Grows when a slow connection proves that wrong. */
const IDLE_MS = 60;
const LONGEST_IDLE_MS = 1000;
/** A recorder that ends without a picture is started again this often. */
const ATTEMPTS = 3;

const STATE_COMMAND =
  'dumpsys power 2>/dev/null | grep -m1 mWakefulness=; dumpsys window displays 2>/dev/null | grep -m1 cur=';

/** Reads the state of the screen from what `dumpsys` says about the power and the display. */
export function parseScreenState(output: string): ScreenState | undefined {
  const size = /\bcur=(\d+)x(\d+)/.exec(output);
  const wakefulness = /mWakefulness=(\w+)/.exec(output)?.[1];
  if (!size) return undefined;
  return {
    type: 'screen',
    // Dozing shows a clock at most, and cannot be recorded.
    on: wakefulness !== 'Asleep' && wakefulness !== 'Dozing',
    width: Number(size[1]),
    height: Number(size[2]),
  };
}

/** Size of the video. Encoders want multiples of 16. */
export function videoSize({ width, height }: { width: number; height: number }, shorter: number) {
  const scale = Math.min(1, shorter / Math.min(width, height));
  const round = (value: number) => Math.max(16, Math.round((value * scale) / 16) * 16);
  return { width: round(width), height: round(height) };
}

const same = (a: ScreenState, b: ScreenState) =>
  a.on === b.on && a.width === b.width && a.height === b.height;

/** Follows the state of the screen in the background, as the recorder does not tell when it changes. */
class StateWatcher {
  current: ScreenState;
  #failure: unknown;
  #ended = false;
  #listeners = new Set<() => void>();

  constructor(initial: ScreenState, lines: AsyncGenerator<string, void, void>) {
    this.current = initial;
    void this.#follow(lines);
  }

  async #follow(lines: AsyncGenerator<string, void, void>): Promise<void> {
    try {
      let output = '';
      for await (const line of lines) {
        if (line !== '--') {
          output += `${line}\n`;
          continue;
        }
        const state = parseScreenState(output);
        output = '';
        if (!state || same(state, this.current)) continue;
        this.current = state;
        this.#notify();
      }
    } catch (error) {
      this.#failure = error;
    }
    this.#ended = true;
    this.#notify();
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }

  /** Aborted once the state is no longer the given one, or cannot be followed any more. */
  until(state: ScreenState): { signal: AbortSignal; dispose(): void } {
    const controller = new AbortController();
    const check = () => {
      if (this.#ended || !same(state, this.current)) controller.abort();
    };
    this.#listeners.add(check);
    check();
    return { signal: controller.signal, dispose: () => this.#listeners.delete(check) };
  }

  assertRunning(device: Device): void {
    if (!this.#ended) return;
    throw (
      this.#failure ??
      new MacaronError('DEVICE_OFFLINE', `${device.name} is no longer reachable.`, {
        details: { device: device.id },
      })
    );
  }
}

/** Waits for one of the signals. */
const aborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });

/**
 * Shows the screen live, as H.264 video from the recorder that is part of Android. It only sends something when the screen changes.
 * Turning the device, and turning its screen off and on, starts a new video, which begins with a key picture.
 */
export async function* streamScreen(
  device: Device,
  { adb }: DeviceContext,
  { signal, size = DEFAULT_SIZE }: ScreenStreamOptions = {},
): AsyncGenerator<ScreenEvent, void, void> {
  await device.assertReady(signal);
  const failed = (reason: string) =>
    new MacaronError('SCREEN_CAPTURE_FAILED', `${device.name} could not send its screen: ${reason}`, {
      details: { device: device.id },
    });
  const [output, help] = await Promise.all([
    adb.shell(device.id, `${STATE_COMMAND}; true`, { signal }),
    adb.shell(device.id, 'screenrecord --help 2>&1 || true', { signal }),
  ]);
  const initial = parseScreenState(output);
  if (!initial) throw failed('the size of its screen is unknown.');
  if (!help.includes('--time-limit')) throw failed('it has no recorder.');
  const limit = /remove the time limit/.test(help) ? ' --time-limit 0' : '';

  const connection = new AbortController();
  const stop = signal ? AbortSignal.any([signal, connection.signal]) : connection.signal;
  // Ends with the connection, as the shell can no longer write then.
  const poll = `while echo "$(${STATE_COMMAND})" && echo --; do sleep 1; done`;
  const watcher = new StateWatcher(initial, adb.lines(device.id, ['shell', poll], stop));
  let idle = IDLE_MS;
  let failures = 0;
  try {
    for (;;) {
      throwIfAborted(signal);
      watcher.assertRunning(device);
      const state = watcher.current;
      yield state;
      const change = watcher.until(state);
      const until = AbortSignal.any([stop, change.signal]);
      try {
        if (!state.on) {
          await aborted(until);
          continue;
        }
        const video = videoSize(state, size);
        // Not every encoder can do every size. Without one, the recorder chooses.
        const chosen = failures === 0 ? ` --size ${video.width}x${video.height}` : '';
        const command = `screenrecord --output-format=h264 --bit-rate ${BIT_RATE}${chosen}${limit} -`;
        let pictures = 0;
        let problem = 'the recorder ended.';
        try {
          for await (const picture of splitPictures(
            adb.stream(device.id, ['exec-out', command], until),
            idle,
            until,
          )) {
            pictures++;
            yield { type: 'picture', ...picture };
          }
        } catch (error) {
          if (until.aborted) continue;
          if (!(error instanceof BrokenVideo)) throw error;
          if (error.reason === 'torn') {
            idle = Math.min(idle * 2, LONGEST_IDLE_MS);
            continue;
          }
          problem = error.text;
        }
        // Its time was up.
        if (pictures > 0) {
          failures = 0;
          continue;
        }
        // The screen may have just been turned off, which takes a moment to be known.
        await Promise.race([aborted(until), sleep(1500, stop)]);
        if (!until.aborted && ++failures === ATTEMPTS) throw failed(problem);
      } finally {
        change.dispose();
      }
    }
  } finally {
    connection.abort();
  }
}
