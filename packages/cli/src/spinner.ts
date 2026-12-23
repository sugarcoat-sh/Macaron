import { stripVTControlCharacters } from 'node:util';

const FRAMES = ['◒', '◐', '◓', '◑'];
const INTERVAL_MS = 120;
const HIDE_CURSOR = '\u001b[?25l';
const SHOW_CURSOR = '\u001b[?25h';
const CLEAR_LINE = '\r\u001b[2K';

/**
 * A line that shows something is going on. The one of @clack/prompts reads the keyboard, and answers Ctrl-C by ending the
 * process at once, successfully and without any cleaning up. This one leaves the keyboard alone, so Ctrl-C stays a signal.
 */
export class Spinner {
  readonly #stream: NodeJS.WriteStream;
  readonly #timer: NodeJS.Timeout;
  readonly #restore = () => this.#stream.write(SHOW_CURSOR);
  #text: string;
  #frame = 0;

  constructor(stream: NodeJS.WriteStream, text: string) {
    this.#stream = stream;
    this.#text = text;
    stream.write(HIDE_CURSOR);
    process.once('exit', this.#restore);
    this.#draw();
    this.#timer = setInterval(() => this.#draw(), INTERVAL_MS).unref();
  }

  message(text: string): void {
    this.#text = text;
  }

  #draw(): void {
    const [line = ''] = stripVTControlCharacters(this.#text).split('\n');
    // A line that wraps could not be cleared again.
    const room = Math.max(0, (this.#stream.columns || 80) - 4);
    const text = [...line].length > room ? `${[...line].slice(0, room).join('')}…` : line;
    this.#stream.write(`${CLEAR_LINE}${FRAMES[this.#frame++ % FRAMES.length]} ${text}`);
  }

  clear(): void {
    clearInterval(this.#timer);
    process.removeListener('exit', this.#restore);
    this.#stream.write(`${CLEAR_LINE}${SHOW_CURSOR}`);
  }
}
