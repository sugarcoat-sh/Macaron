import { StringDecoder } from 'node:string_decoder';
import { Macaron, MacaronError, type ProgressEvent } from '@sugarcoat.sh/macaron-core';
import type { z } from 'zod';
import { createContext, resolveInput } from './context.ts';
import type { AnyCommand, CommandContext } from './define.ts';
import { METHODS } from './methods.ts';
import { type Choice, Prompts } from './prompts.ts';
import {
  callParamsSchema,
  cancelParamsSchema,
  type InitializeResult,
  initializeParamsSchema,
  LineDecoder,
  messageSchema,
  PROTOCOL_VERSION,
  type PromptParams,
  type PromptResult,
  promptResultSchema,
  type RequestId,
  RPC_ERRORS,
  type RpcError,
  type RpcMessage,
} from './protocol.ts';
import { type Streams, Terminal } from './terminal.ts';
import { VERSION } from './version.ts';

/** Events are sent in groups this often, as a busy log has thousands per second. */
const EVENT_INTERVAL_MS = 30;
const PROGRESS_INTERVAL_MS = 100;

class ProtocolError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** Asks the client, which asks the user. */
class RemotePrompts extends Prompts {
  readonly #ask: (prompt: Omit<PromptParams, 'id'>) => Promise<PromptResult['value']>;

  constructor(
    streams: Streams,
    signal: AbortSignal,
    ask: (prompt: Omit<PromptParams, 'id'>) => Promise<PromptResult['value']>,
  ) {
    super(streams, signal);
    this.#ask = ask;
  }

  async #answer(
    prompt: Omit<PromptParams, 'id'>,
    check: (value: string | boolean) => string | undefined = () => undefined,
  ): Promise<string | boolean> {
    let problem: string | undefined;
    for (;;) {
      const value = await this.#ask({ ...prompt, problem });
      if (value === null) throw new MacaronError('OPERATION_CANCELLED', 'Cancelled.');
      problem = check(value);
      if (problem === undefined) return value;
    }
  }

  override async select<T extends string>(message: string, choices: readonly Choice<T>[]): Promise<T> {
    const known = choices.map(({ value, label, hint }) => ({ value, label, hint }));
    return (await this.#answer({ kind: 'select', message, choices: known }, (value) =>
      choices.some((choice) => choice.value === value) ? undefined : 'Choose one of these.',
    )) as T;
  }

  override async confirm(message: string, initial = false): Promise<boolean> {
    return (await this.#answer({ kind: 'confirm', message, initial })) === true;
  }

  override async text(
    message: string,
    { placeholder, check }: { placeholder?: string; check?: (value: string) => string | undefined } = {},
  ): Promise<string> {
    const answer = await this.#answer({ kind: 'text', message, placeholder }, (value) =>
      value === '' ? 'Enter a value.' : check?.(String(value)),
    );
    return String(answer);
  }

  override async secret(message: string, check?: (value: string) => string | undefined): Promise<string> {
    return String(await this.#answer({ kind: 'secret', message }, (value) => check?.(String(value))));
  }
}

/** One client, from its first message until it closes stdin. */
export class RpcSession {
  readonly #streams: Streams;
  readonly #terminal: Terminal;
  readonly #calls = new Map<RequestId, AbortController>();
  readonly #questions = new Map<RequestId, { resolve(value: unknown): void; reject(error: Error): void }>();
  #initialized = false;
  #questionCount = 0;

  constructor(streams: Streams) {
    this.#streams = streams;
    // stdout belongs to the protocol.
    this.#terminal = new Terminal(
      { ...streams, stdout: streams.stderr },
      { json: true, quiet: true, verbose: false },
    );
  }

  #send(message: Omit<RpcMessage, 'jsonrpc'>): boolean {
    return this.#streams.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  #fail(id: RequestId | undefined, error: RpcError): void {
    this.#send({ id: id ?? null, error });
  }

  receive(line: string): void {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      this.#fail(undefined, { code: RPC_ERRORS.parse, message: 'This is not JSON.' });
      return;
    }
    const parsed = messageSchema.safeParse(json);
    if (!parsed.success) {
      this.#fail(undefined, { code: RPC_ERRORS.invalidRequest, message: 'This is not a JSON-RPC message.' });
      return;
    }
    const { method, params, result, error } = parsed.data;
    const id = parsed.data.id ?? undefined;
    if (method === undefined) {
      const question = id === undefined ? undefined : this.#questions.get(id);
      if (error) question?.reject(new MacaronError('OPERATION_CANCELLED', error.message));
      else question?.resolve(result);
      return;
    }
    if (id === undefined) {
      const cancel = method === 'cancel' ? cancelParamsSchema.safeParse(params) : undefined;
      if (cancel?.success) this.#calls.get(cancel.data.id)?.abort();
      return;
    }
    void this.#answer(id, method, params);
  }

  async #answer(id: RequestId, method: string, params: unknown): Promise<void> {
    try {
      if (method === 'initialize') {
        this.#send({ id, result: this.#initialize(params) });
        return;
      }
      if (!this.#initialized)
        throw new ProtocolError(RPC_ERRORS.invalidRequest, 'The first request has to be initialize.');
      if (this.#calls.has(id))
        throw new ProtocolError(RPC_ERRORS.invalidRequest, `There is a request with the id ${id} already.`);
      const command = Object.hasOwn(METHODS, method) ? METHODS[method as keyof typeof METHODS] : undefined;
      if (!command) throw new ProtocolError(RPC_ERRORS.methodNotFound, `There is no method "${method}".`);
      const controller = new AbortController();
      this.#calls.set(id, controller);
      try {
        this.#send({ id, result: await this.#call(id, command, params, controller) });
      } finally {
        this.#calls.delete(id);
      }
    } catch (error) {
      if (error instanceof ProtocolError) return this.#fail(id, { code: error.code, message: error.message });
      const data = MacaronError.from(error).toJSON();
      this.#fail(id, { code: RPC_ERRORS.macaron, message: data.message, data });
    }
  }

  #initialize(params: unknown): InitializeResult {
    const { protocolVersion } = this.#parse(initializeParamsSchema, params);
    if (protocolVersion !== PROTOCOL_VERSION) {
      throw new ProtocolError(
        RPC_ERRORS.invalidRequest,
        `Macaron ${VERSION} speaks version ${PROTOCOL_VERSION} of the protocol, not ${protocolVersion}.`,
      );
    }
    this.#initialized = true;
    return { protocolVersion, version: VERSION, methods: Object.keys(METHODS) };
  }

  #parse<T extends z.ZodType>(schema: T, params: unknown): z.output<T> {
    const parsed = schema.safeParse(params ?? {});
    if (parsed.success) return parsed.data;
    const [issue] = parsed.error.issues;
    throw new ProtocolError(
      RPC_ERRORS.invalidParams,
      `${issue?.path.join('.') || 'params'}: ${issue?.message}`,
    );
  }

  async #ask(
    id: RequestId,
    prompt: Omit<PromptParams, 'id'>,
    signal: AbortSignal,
  ): Promise<PromptResult['value']> {
    const question = `prompt-${++this.#questionCount}`;
    const answer = new Promise<unknown>((resolve, reject) => {
      this.#questions.set(question, { resolve, reject });
      signal.addEventListener('abort', () => reject(new MacaronError('OPERATION_CANCELLED', 'Cancelled.')), {
        once: true,
      });
    });
    this.#send({ id: question, method: 'prompt', params: { ...prompt, id } });
    try {
      return promptResultSchema.parse(await answer).value;
    } finally {
      this.#questions.delete(question);
    }
  }

  async #call(
    id: RequestId,
    command: AnyCommand,
    params: unknown,
    controller: AbortController,
  ): Promise<unknown> {
    const {
      input: given,
      device,
      timeout,
      confirmed,
      dryRun,
      interactive,
    } = this.#parse(callParamsSchema, params);
    const { signal } = controller;
    const timer =
      timeout === undefined || command.handlesTimeout
        ? undefined
        : setTimeout(
            () =>
              controller.abort(new MacaronError('OPERATION_TIMEOUT', `Gave up after ${timeout / 1000}s.`)),
            timeout,
          );
    let last = Number.NEGATIVE_INFINITY;
    const context = createContext({
      macaron: new Macaron(),
      signal,
      options: {
        ...{ json: true, nonInteractive: !interactive, quiet: true, verbose: false },
        ...{ yes: confirmed, dryRun, device, timeout },
      },
      terminal: this.#terminal,
      prompts: interactive
        ? new RemotePrompts(this.#streams, signal, (prompt) => this.#ask(id, prompt, signal))
        : undefined,
      onProgress: (event: ProgressEvent) => {
        const now = performance.now();
        if (now - last < PROGRESS_INTERVAL_MS && event.percent !== 100) return;
        last = now;
        this.#send({ method: 'progress', params: { id, event } });
      },
    });
    try {
      const input = await resolveInput(command, given, context);
      if (dryRun || (command.destructive && !confirmed)) {
        const plan = await command.plan?.(context, input);
        if (dryRun) return plan ?? { summary: 'This changes nothing.', effects: [] };
        throw new MacaronError('CONFIRMATION_REQUIRED', `${plan?.summary} This needs confirmation.`, {
          details: { plan },
        });
      }
      if (command.stream && (command.streams?.(input) ?? true)) {
        await this.#stream(id, command.stream(context, input));
        return null;
      }
      if (!command.run) throw new Error(`${command.path.join(' ')} has no result.`);
      return await command.run(context, input);
    } finally {
      clearTimeout(timer);
    }
  }

  async #stream(id: RequestId, source: AsyncGenerator<unknown, void, void>): Promise<void> {
    let events: unknown[] = [];
    let timer: NodeJS.Timeout | undefined;
    let full: Promise<void> | undefined;
    let last = Number.NEGATIVE_INFINITY;
    const flush = () => {
      timer = undefined;
      last = performance.now();
      if (events.length === 0) return;
      const accepted = this.#send({ method: 'events', params: { id, events } });
      events = [];
      // Waiting here slows down the source, instead of filling memory when the client cannot keep up.
      if (!accepted)
        full ??= new Promise((resolve) => {
          this.#streams.stdout.once('drain', () => {
            full = undefined;
            resolve();
          });
        });
    };
    try {
      for await (const event of source) {
        events.push(event);
        // One that comes after a pause goes out at once.
        timer ??= setTimeout(flush, Math.max(0, last + EVENT_INTERVAL_MS - performance.now()));
        if (full) await full;
      }
    } finally {
      clearTimeout(timer);
      flush();
    }
  }

  /** Stops everything that is going on. */
  close(): void {
    for (const controller of this.#calls.values()) controller.abort();
  }
}

/** Serves one client over stdin and stdout, until it closes them. */
export async function serve({ signal, terminal }: CommandContext): Promise<void> {
  const { streams } = terminal;
  if (streams.stdin.isTTY)
    terminal.note('This is for other programs. Waiting for one. Press Ctrl-C to stop.');
  const session = new RpcSession(streams);
  const characters = new StringDecoder('utf8');
  const lines = new LineDecoder();
  await new Promise<void>((resolve, reject) => {
    streams.stdin.on('data', (chunk: Buffer) => {
      try {
        for (const line of lines.push(characters.write(chunk))) session.receive(line);
      } catch (error) {
        reject(error);
      }
    });
    streams.stdin.once('end', resolve).once('close', resolve).once('error', reject);
    signal.addEventListener('abort', () => resolve(), { once: true });
  }).finally(() => {
    session.close();
    streams.stdin.pause();
  });
}
