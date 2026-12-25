import { PassThrough } from 'node:stream';
import type { Device, DeviceContext } from './device.ts';
import { MacaronError } from './errors.ts';
import { sleep } from './util.ts';

/** Before Android 12, each event had to start a virtual machine of its own, which took longer than most gestures. */
const FIRST_API_LEVEL = 31;
/** How long a finger that is still down may take to be lifted, once nobody needs the connection any more. */
const CLOSE_MS = 1000;

/**
 * Passes on one event for each line, and answers it. Lifts the finger when the connection ends, which must not end it first.
 * `input` returns once the app has dealt with the event, so events are never sent faster than they can be used.
 */
const SCRIPT = `trap '' HUP
echo ready
last=
cancel() { input motionevent CANCEL $1 $2 || input motionevent UP $1 $2; }
while read -r action x y; do
  if [ $action = CANCEL ]; then problem=$(cancel $x $y 2>&1 </dev/null)
  else problem=$(input motionevent $action $x $y 2>&1 </dev/null); fi
  case $action in DOWN|MOVE) last="$x $y" ;; *) last= ;; esac
  case $problem in
    *Error*|*Exception*) echo "$problem" | grep -m1 -E 'Error|Exception' ;;
    *) echo ok ;;
  esac
done
[ -z "$last" ] || cancel $last >/dev/null 2>&1 </dev/null`;

export type TouchAction = 'down' | 'move' | 'up' | 'cancel';

/** One finger on the screen, which can stay there for as long as it likes. Needs Android 12. */
export class Touchscreen {
  readonly #events = new PassThrough();
  readonly #waiting: { resolve(): void; reject(error: unknown): void }[] = [];
  readonly #stop = new AbortController();
  readonly #ready: Promise<void>;
  /** Fulfilled once the connection has ended, with the reason unless that was `close`. */
  readonly ended: Promise<unknown>;
  #isDown = false;
  #failure: unknown;

  private constructor(device: Device, { adb }: DeviceContext) {
    const gone = (cause?: unknown) =>
      new MacaronError('DEVICE_OFFLINE', `${device.name} is no longer reachable.`, {
        details: { device: device.id },
        cause,
      });
    const explain = (error: unknown) =>
      error instanceof MacaronError && error.code === 'TOOL_FAILED' ? gone(error) : error;
    this.#ready = this.#expect();
    const lines = adb.lines(device.id, ['shell', SCRIPT], this.#stop.signal, { feed: this.#events });
    this.ended = this.#read(lines, device).then(
      () => this.#end(this.#events.writableEnded ? undefined : gone()),
      (error) => this.#end(this.#events.writableEnded ? undefined : explain(error)),
    );
  }

  static async open(
    device: Device,
    context: DeviceContext,
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<Touchscreen> {
    await device.assertReady(signal);
    const { apiLevel, androidVersion } = device.summary;
    if (apiLevel !== null && apiLevel < FIRST_API_LEVEL) {
      throw new MacaronError(
        'TOUCH_UNAVAILABLE',
        `Moving a finger freely needs Android 12. ${device.name} has Android ${androidVersion ?? apiLevel}.`,
        { suggestion: 'Tap and swipe instead.', details: { device: device.id, apiLevel } },
      );
    }
    const screen = new Touchscreen(device, context);
    const stop = () => screen.#stop.abort();
    signal?.addEventListener('abort', stop, { once: true });
    try {
      await screen.#ready;
      return screen;
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  }

  #expect(): Promise<void> {
    return new Promise((resolve, reject) => this.#waiting.push({ resolve, reject }));
  }

  async #read(lines: AsyncGenerator<string, void, void>, device: Device): Promise<void> {
    for await (const line of lines) {
      const event = this.#waiting.shift();
      if (line === 'ready' || line === 'ok') event?.resolve();
      else
        event?.reject(
          new MacaronError('NOT_ALLOWED', `${device.name} did not accept the touch: ${line.trim()}`, {
            suggestion:
              'Some phones only allow this after turning on "USB debugging (Security settings)" in the developer options.',
            details: { device: device.id },
          }),
        );
    }
  }

  #end(reason: unknown): unknown {
    this.#failure = reason ?? new MacaronError('OPERATION_CANCELLED', 'The connection was closed.');
    for (const event of this.#waiting.splice(0)) event.reject(this.#failure);
    return reason;
  }

  /** Fulfilled once the app has dealt with it. Positions are in pixels from the top left. */
  async send(action: TouchAction, x: number, y: number): Promise<void> {
    if (this.#failure !== undefined) throw this.#failure;
    if (this.#events.writableEnded)
      throw new MacaronError('OPERATION_CANCELLED', 'The connection was closed.');
    this.#isDown = action === 'down' || action === 'move';
    const done = this.#expect();
    this.#events.write(`${action.toUpperCase()} ${Math.round(x)} ${Math.round(y)}\n`);
    await done;
  }

  /** Lifts the finger if it is still down, and closes the connection. */
  async close(): Promise<void> {
    this.#events.end();
    if (this.#isDown) await Promise.race([this.ended, sleep(CLOSE_MS)]);
    this.#stop.abort();
    await this.ended;
  }
}
