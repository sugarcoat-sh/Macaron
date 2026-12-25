import type { Device, DeviceContext } from './device.ts';
import { MacaronError } from './errors.ts';
import { Touchscreen } from './touchscreen.ts';

/** Friendly names for keys whose Android name is not obvious. Any KEYCODE_ name or number works as well. */
const KEY_ALIASES: Record<string, string> = {
  recents: 'APP_SWITCH',
  up: 'DPAD_UP',
  down: 'DPAD_DOWN',
  left: 'DPAD_LEFT',
  right: 'DPAD_RIGHT',
  backspace: 'DEL',
  delete: 'FORWARD_DEL',
  esc: 'ESCAPE',
  play: 'MEDIA_PLAY_PAUSE',
};

export function resolveKey(key: string): string {
  if (/^\d+$/.test(key)) return key;
  const name =
    KEY_ALIASES[key.toLowerCase()] ??
    key
      .toUpperCase()
      .replaceAll('-', '_')
      .replace(/^KEYCODE_/, '');
  if (!/^[A-Z0-9_]+$/.test(name)) {
    throw new MacaronError('INVALID_ARGUMENT', `"${key}" is not a key name.`, {
      suggestion: 'Use a name such as back, home, enter or volume-up, or a KEYCODE_ constant.',
    });
  }
  return `KEYCODE_${name}`;
}

export class Input {
  readonly #device: Device;
  readonly #context: DeviceContext;

  constructor(device: Device, context: DeviceContext) {
    this.#device = device;
    this.#context = context;
  }

  async #run(args: string[], signal?: AbortSignal): Promise<void> {
    await this.#device.assertReady(signal);
    const output = await this.#context.adb.shell(this.#device.id, ['input', ...args], { signal });
    if (/^Error|Exception/m.test(output)) {
      throw new MacaronError(
        'INVALID_ARGUMENT',
        output.trim().split('\n')[0] ?? 'Android rejected the input.',
      );
    }
  }

  /** Taps at a position in pixels from the top left. */
  async tap(x: number, y: number, options: { signal?: AbortSignal } = {}): Promise<void> {
    await this.#run(['tap', String(x), String(y)], options.signal);
  }

  /** Swipes between two points. The same start and end point makes a long press. */
  async swipe(
    from: { x: number; y: number },
    to: { x: number; y: number },
    options: { duration?: number; signal?: AbortSignal } = {},
  ): Promise<void> {
    const points = [from.x, from.y, to.x, to.y, options.duration ?? 300];
    await this.#run(['swipe', ...points.map(String)], options.signal);
  }

  /** For gestures that are made up while they happen, such as dragging something around. Has to be closed. */
  touchscreen(options: { signal?: AbortSignal } = {}): Promise<Touchscreen> {
    return Touchscreen.open(this.#device, this.#context, options);
  }

  /** Types into the focused field. Android's input tool only supports printable ASCII. */
  async text(value: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    if (!/^[\x20-\x7e]+$/.test(value)) {
      throw new MacaronError('INVALID_ARGUMENT', 'Only printable ASCII text can be typed.', {
        suggestion: 'Send line breaks with "macaron input key enter".',
      });
    }
    // `input text` reads %s as a space and has no escape for it, so a literal "%s" is sent in two parts.
    for (const part of value.split(/(?<=%)(?=s)/)) {
      await this.#run(['text', part.replaceAll(' ', '%s')], options.signal);
    }
  }

  async key(key: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    await this.#run(['keyevent', resolveKey(key)], options.signal);
  }
}
