import { autocomplete, confirm, isCancel, password, select, text } from '@clack/prompts';
import { MacaronError } from '@sugarcoat.sh/macaron-core';
import type { Streams } from './terminal.ts';

export interface Choice<T> {
  value: T;
  label: string;
  hint?: string;
}

/** Longer lists than this get a search field. */
const SEARCHABLE_LENGTH = 8;

/** Interactive questions. They are drawn on stderr, so stdout can still be piped. */
export class Prompts {
  readonly #common: { input: NodeJS.ReadStream; output: NodeJS.WriteStream; signal: AbortSignal };

  constructor(streams: Streams, signal: AbortSignal) {
    this.#common = { input: streams.stdin, output: streams.stderr, signal };
  }

  async #answer<T>(answer: Promise<T>): Promise<Exclude<T, symbol>> {
    const value = await answer;
    if (isCancel(value)) throw new MacaronError('OPERATION_CANCELLED', 'Cancelled.');
    return value as Exclude<T, symbol>;
  }

  async select<T extends string>(message: string, choices: readonly Choice<T>[]): Promise<T> {
    const options = choices.map(({ value, label, hint }) => ({ value: value as string, label, hint }));
    const answer =
      choices.length > SEARCHABLE_LENGTH
        ? autocomplete({ message, options, maxItems: 10, ...this.#common })
        : select({ message, options, ...this.#common });
    return (await this.#answer(answer)) as T;
  }

  async confirm(message: string, initialValue = false): Promise<boolean> {
    return this.#answer(confirm({ message, initialValue, ...this.#common }));
  }

  async text(
    message: string,
    options: { placeholder?: string; check?: (value: string) => string | undefined } = {},
  ): Promise<string> {
    const { placeholder, check } = options;
    const validate = (value: string | undefined) => (value ? check?.(value) : 'Enter a value.');
    return this.#answer(text({ message, placeholder, validate, ...this.#common }));
  }

  async secret(message: string, check?: (value: string) => string | undefined): Promise<string> {
    const validate = check && ((value: string | undefined) => check(value ?? ''));
    return (await this.#answer(password({ message, validate, ...this.#common }))) ?? '';
  }
}
