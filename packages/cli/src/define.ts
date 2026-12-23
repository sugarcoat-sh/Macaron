import type { Device, Macaron, MacaronErrorCode, ProgressEvent } from '@sugarcoat.sh/macaron-core';
import type { z } from 'zod';
import type { Prompts } from './prompts.ts';
import type { Terminal } from './terminal.ts';

export interface Example {
  command: string;
  description: string;
}

/** What a command is about to do, shown by `--dry-run` and before asking for confirmation. */
export interface Plan {
  summary: string;
  effects: string[];
}

export interface GlobalOptions {
  json: boolean;
  nonInteractive: boolean;
  quiet: boolean;
  verbose: boolean;
  yes: boolean;
  dryRun: boolean;
  device?: string;
  /** Milliseconds. */
  timeout?: number;
}

export interface CommandContext {
  macaron: Macaron;
  signal: AbortSignal;
  options: GlobalOptions;
  terminal: Terminal;
  /** Present only when it is fine to ask questions. */
  prompts: Prompts | undefined;
  onProgress(event: ProgressEvent): void;
  /** The device to act on: --device, the configured default, the only one connected, or the user's pick. */
  device(): Promise<Device>;
  /** Runs another command as part of this one, including its prompts. */
  invoke<R>(command: Erased<R>, input: Record<string, unknown>): Promise<R>;
}

/** One of the values that Tab completes. */
export interface Suggestion {
  value: string;
  hint?: string;
}

type PromptFor<T> = (context: CommandContext, input: Record<string, unknown>) => Promise<T | undefined>;

/**
 * One command. Everything about it derives from this: argument parsing, validation, prompts, help,
 * `macaron schema` and the reference documentation.
 */
export interface Command<
  I extends z.ZodObject = z.ZodObject,
  O extends z.ZodObject<z.ZodRawShape> = z.ZodObject<z.ZodRawShape>,
  R = z.output<O>,
  E extends z.ZodObject<z.ZodRawShape> = O,
> {
  path: readonly string[];
  /** Other ways to call the command, such as `devices` for `device list`. */
  aliases?: readonly string[];
  summary: string;
  description?: string;
  input: I;
  /** Input fields taken as positional arguments, in order. An array field takes all that remain. */
  positionals?: readonly (keyof z.output<I> & string)[];
  output: O;
  /** Shape of each event, for commands that can stream. */
  event?: E;
  errors?: readonly MacaronErrorCode[];
  examples: readonly [Example, ...Example[]];
  /** Acts on a device and accepts --device. */
  usesDevice?: boolean;
  /** Cannot be undone. Asks for confirmation, or needs --yes. */
  destructive?: boolean;
  /** Required for every command that changes something. Must not change anything itself. */
  plan?(context: CommandContext, input: z.output<I>): Promise<Plan>;
  /** Asked for when the value was not given and the terminal is interactive. */
  prompt?: { [K in keyof z.output<I>]?: PromptFor<z.output<I>[K]> };
  /** What Tab completes a parameter to, where that is not simply the choices its prompt offers. */
  suggest?: {
    [K in keyof z.output<I>]?: (
      context: CommandContext,
      input: Record<string, unknown>,
    ) => Promise<Suggestion[]>;
  };
  /** Asked last in an interactive terminal, for optional settings that few people need. */
  refine?(context: CommandContext, input: Record<string, unknown>): Promise<Partial<z.input<I>>>;
  /** --timeout limits a phase of the command, which reports it better than a general timeout would. */
  handlesTimeout?: boolean;
  /** Everything after the first positional belongs to another program, options included. */
  passThrough?: boolean;
  run?(context: CommandContext, input: z.output<I>): Promise<R>;
  render?(context: CommandContext, result: R): void;
  /** Yields events until stopped, instead of returning one result. */
  stream?(context: CommandContext, input: z.output<I>): AsyncGenerator<z.output<E>, void, void>;
  renderEvent?(context: CommandContext, event: z.output<E>): void;
  /** Whether this input streams, for commands that support both. */
  streams?(input: z.output<I>): boolean;
  /** Hands the terminal to another program and returns its exit code. */
  attach?(context: CommandContext, input: z.output<I>): Promise<number>;
}

type AnyObject = z.ZodObject<z.ZodRawShape>;

/**
 * A command whose own types have been set aside, so that all fit in one list. What it returns stays, for commands that
 * build on another's result. So do its input and events, but only on paper: clients of `macaron rpc` get their types there.
 */
export type Erased<R, I = unknown, E = unknown> = Command<z.ZodObject, AnyObject, R, AnyObject> & {
  readonly types?: { input: I; event: E };
};
export type AnyCommand = Erased<unknown>;

/** Checks a definition against its own schemas, then erases its types so that commands fit in one list. */
export function defineCommand<I extends z.ZodObject, O extends AnyObject, E extends AnyObject = O>(
  command: Command<I, O, z.output<O>, E>,
): Erased<z.output<O>, z.input<I>, z.output<E>> {
  return command as unknown as Erased<z.output<O>, z.input<I>, z.output<E>>;
}
