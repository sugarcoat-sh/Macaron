/** A finger on the screen of a device, which is where the pointer is, for as long as it is held down. */
import type { MethodInput, RpcCallError } from '@sugarcoat.sh/macaron/rpc';
import { call, stream } from './backend.ts';

type Touch = Omit<MethodInput<'input.touch'>, 'id'>;

export class Finger {
  readonly #device: string;
  readonly #onError: (error: unknown) => void;
  #connection: AbortController | undefined;
  /** What events go to, or undefined if this device only knows taps and swipes. */
  #opened: Promise<string | undefined> | undefined;
  #waiting: Touch[] = [];
  #sending = false;
  #unavailable = false;
  /** Something went wrong, so the rest of this gesture means nothing. */
  #broken = false;

  constructor(device: string, onError: (error: unknown) => void) {
    this.#device = device;
    this.#onError = onError;
  }

  /** Connects, which takes a moment, so it is better done before it is needed. Tells whether the device can do this. */
  async ready(): Promise<boolean> {
    return (await this.#connect()) !== undefined;
  }

  #connect(): Promise<string | undefined> {
    if (this.#unavailable) return Promise.resolve(undefined);
    this.#opened ??= this.#open();
    return this.#opened;
  }

  #open(): Promise<string | undefined> {
    const connection = new AbortController();
    this.#connection = connection;
    return new Promise((resolve, reject) => {
      stream('input.touches', {}, ([event]) => event && resolve(event.id), {
        device: this.#device,
        signal: connection.signal,
      })
        .then(() => reject(new Error('The connection was closed.')), reject)
        // The next touch tries again.
        .finally(() => {
          if (this.#connection === connection) this.#opened = undefined;
        });
    }).catch((error: RpcCallError) => {
      if (error.code !== 'TOUCH_UNAVAILABLE') throw error;
      this.#unavailable = true;
      return undefined;
    }) as Promise<string | undefined>;
  }

  /** Events are sent one after another. Movements that come faster than that are left out. */
  send(event: Touch): void {
    if (event.action === 'down') this.#broken = false;
    if (this.#broken) return;
    if (event.action === 'move' && this.#waiting.at(-1)?.action === 'move') this.#waiting.pop();
    this.#waiting.push(event);
    void this.#work();
  }

  async #work(): Promise<void> {
    if (this.#sending) return;
    this.#sending = true;
    try {
      const id = await this.#connect();
      for (let event = this.#waiting.shift(); event; event = this.#waiting.shift()) {
        if (id !== undefined) await call('input.touch', { id, ...event });
      }
    } catch (error) {
      this.#broken = true;
      this.#waiting = [];
      if (!this.#connection?.signal.aborted) this.#onError(error);
    } finally {
      this.#sending = false;
    }
  }

  /** Also lifts it, if it is still down. */
  close(): void {
    this.#connection?.abort();
  }
}
