/**
 * A client for `macaron rpc`. It neither starts the process nor knows how to reach it: whoever creates it passes on
 * what the process prints and writes what it wants to say. It works in browsers.
 */
import type { MethodEvent, MethodInput, MethodName, MethodResult } from './methods.ts';
import {
  type CallParams,
  type InitializeResult,
  initializeResultSchema,
  LineDecoder,
  messageSchema,
  PROTOCOL_VERSION,
  type PromptParams,
  type PromptResult,
  promptParamsSchema,
  RPC_ERRORS,
  type RpcError,
} from './protocol.ts';

export type { MethodEvent, MethodInput, MethodName, MethodResult } from './methods.ts';
export { PROTOCOL_VERSION, type PromptParams, type PromptResult } from './protocol.ts';

/** What an operation reports while it runs. */
export interface Progress {
  operation: string;
  stage: string;
  message: string;
  percent: number | null;
}

export interface Plan {
  summary: string;
  effects: string[];
}

/** A failed call. `code` is one of the error codes of Macaron, or PROTOCOL_ERROR or DISCONNECTED. */
export class RpcCallError extends Error {
  override readonly name = 'RpcCallError';
  readonly code: string;
  readonly suggestion: string | undefined;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: string, message: string, suggestion?: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.suggestion = suggestion;
    this.details = details;
  }
}

export interface CallOptions extends Pick<CallParams, 'device' | 'timeout' | 'confirmed'> {
  signal?: AbortSignal;
  onProgress?: (progress: Progress) => void;
  /** Answers questions of the server. Without it, what is missing is an error. */
  onPrompt?: (prompt: PromptParams) => Promise<PromptResult['value']>;
}

interface Pending {
  resolve(result: unknown): void;
  reject(error: Error): void;
  options: CallOptions;
  onEvents?: (events: unknown[]) => void;
}

export class RpcClient {
  readonly #write: (line: string) => void;
  readonly #lines = new LineDecoder();
  readonly #pending = new Map<number, Pending>();
  #count = 0;
  #closed: RpcCallError | undefined;

  constructor(write: (line: string) => void) {
    this.#write = write;
  }

  /** Has to be the first call. Fails if the server speaks another version of the protocol. */
  async initialize(): Promise<InitializeResult> {
    const result = await this.#request('initialize', { protocolVersion: PROTOCOL_VERSION }, {});
    return initializeResultSchema.parse(result);
  }

  call<M extends MethodName>(
    method: M,
    input: MethodInput<M>,
    options: CallOptions = {},
  ): Promise<MethodResult<M>> {
    return this.#request(method, this.#params(input, options), options) as Promise<MethodResult<M>>;
  }

  /** What a call would change. */
  plan<M extends MethodName>(method: M, input: MethodInput<M>, options: CallOptions = {}): Promise<Plan> {
    const params = { ...this.#params(input, options), dryRun: true };
    return this.#request(method, params, options) as Promise<Plan>;
  }

  /** Passes on events until there are no more, or until `signal` stops it. Both end it without an error. */
  async stream<M extends MethodName>(
    method: M,
    input: MethodInput<M>,
    onEvents: (events: MethodEvent<M>[]) => void,
    options: CallOptions = {},
  ): Promise<void> {
    try {
      await this.#request(method, this.#params(input, options), options, onEvents as Pending['onEvents']);
    } catch (error) {
      if (!options.signal?.aborted) throw error;
    }
  }

  #params(input: unknown, { device, timeout, confirmed, onPrompt }: CallOptions): CallParams {
    return {
      input: input as Record<string, unknown>,
      device,
      timeout,
      confirmed,
      interactive: Boolean(onPrompt),
    };
  }

  #request(
    method: string,
    params: unknown,
    options: CallOptions,
    onEvents?: Pending['onEvents'],
  ): Promise<unknown> {
    const { signal } = options;
    if (this.#closed) return Promise.reject(this.#closed);
    if (signal?.aborted) return Promise.reject(new RpcCallError('OPERATION_CANCELLED', 'Cancelled.'));
    const id = ++this.#count;
    // The server answers a cancelled call as well, once it has cleaned up.
    const cancel = () => this.#send({ method: 'cancel', params: { id } });
    signal?.addEventListener('abort', cancel, { once: true });
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, options, onEvents });
      this.#send({ id, method, params });
    }).finally(() => {
      this.#pending.delete(id);
      signal?.removeEventListener('abort', cancel);
    });
  }

  #send(message: Record<string, unknown>): void {
    if (!this.#closed) this.#write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  /** Takes what the server prints, in pieces of any size. */
  receive(chunk: string): void {
    for (const line of this.#lines.push(chunk)) this.#handle(line);
  }

  #handle(line: string): void {
    const { id, method, params, result, error } = messageSchema.parse(JSON.parse(line));
    if (method === 'prompt' && id != null) {
      void this.#prompt(id, promptParamsSchema.parse(params));
      return;
    }
    if (method !== undefined) {
      const { id: call, event, events } = params as { id: number; event?: Progress; events?: unknown[] };
      const pending = this.#pending.get(call);
      if (method === 'progress' && event) pending?.options.onProgress?.(event);
      if (method === 'events' && events) pending?.onEvents?.(events);
      return;
    }
    const pending = this.#pending.get(Number(id));
    if (error) pending?.reject(toError(error));
    else pending?.resolve(result);
  }

  async #prompt(id: string | number, prompt: PromptParams): Promise<void> {
    const ask = this.#pending.get(Number(prompt.id))?.options.onPrompt;
    try {
      this.#send({ id, result: { value: ask ? await ask(prompt) : null } satisfies PromptResult });
    } catch (error) {
      this.#send({ id, error: { code: RPC_ERRORS.macaron, message: String(error) } });
    }
  }

  /** The server is gone. Everything that waits for it fails. */
  close(reason = 'Macaron stopped unexpectedly.'): void {
    this.#closed ??= new RpcCallError('DISCONNECTED', reason);
    for (const pending of this.#pending.values()) pending.reject(this.#closed);
  }
}

function toError({ message, data }: RpcError): RpcCallError {
  return new RpcCallError(data?.code ?? 'PROTOCOL_ERROR', message, data?.suggestion, data?.details);
}
