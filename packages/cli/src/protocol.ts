/**
 * The messages between `macaron rpc` and its client: JSON-RPC 2.0, one message per line of UTF-8 text.
 *
 * - The client starts with `initialize`, then calls methods. Any number may run at once.
 * - While a method runs, the server sends `progress`, and for methods that stream, `events`. A stream is a call that
 *   ends when there is nothing more to come, or when it is cancelled.
 * - The client stops a call with `cancel`. It is answered all the same, with the error OPERATION_CANCELLED.
 * - The server may ask something with a request of its own, `prompt`, if the call said that it is `interactive`.
 *
 * This file has no dependencies on Node.js, so that a client in a browser can use it.
 */
import { z } from 'zod';

/** Raised when a client of the previous version would no longer work. */
export const PROTOCOL_VERSION = 1;

/** Error codes of JSON-RPC itself, and the one for everything Macaron reports, which comes with details as `data`. */
export const RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  macaron: -32000,
} as const;

const idSchema = z.union([z.string(), z.number()]);
export type RequestId = z.infer<typeof idSchema>;

export const rpcErrorSchema = z.object({
  code: z.number(),
  message: z.string(),
  data: z
    .object({
      code: z.string(),
      message: z.string(),
      suggestion: z.string().optional(),
      details: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
});
export type RpcError = z.infer<typeof rpcErrorSchema>;

/** Any message, in either direction. */
export const messageSchema = z.object({
  jsonrpc: z.literal('2.0'),
  /** Null in the answer to a request that could not be read. */
  id: idSchema.nullish(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: rpcErrorSchema.optional(),
});
export type RpcMessage = z.infer<typeof messageSchema>;

export const initializeParamsSchema = z.object({ protocolVersion: z.number() });
export const initializeResultSchema = z.object({
  protocolVersion: z.number(),
  version: z.string().describe('Version of Macaron.'),
  methods: z.array(z.string()),
});
export type InitializeResult = z.infer<typeof initializeResultSchema>;

/** Parameters of every method other than `initialize`. */
export const callParamsSchema = z.strictObject({
  input: z.record(z.string(), z.unknown()).default({}),
  /** Device to act on: alias, id, emulator name or model. */
  device: z.string().optional(),
  /** Milliseconds. */
  timeout: z.number().positive().optional(),
  /** The user has confirmed this. Without it, methods that destroy something fail and describe what they would do. */
  confirmed: z.boolean().default(false),
  /** Only describe what would change. The result is a plan. */
  dryRun: z.boolean().default(false),
  /** The client answers prompts. Without it, what is missing is an error. */
  interactive: z.boolean().default(false),
});
export type CallParams = z.input<typeof callParamsSchema>;

export const cancelParamsSchema = z.object({ id: idSchema });

export const planSchema = z.object({ summary: z.string(), effects: z.array(z.string()) });

export const promptParamsSchema = z.object({
  /** The call that needs the answer. */
  id: idSchema,
  kind: z.enum(['select', 'confirm', 'text', 'secret']),
  message: z.string(),
  choices: z
    .array(z.object({ value: z.string(), label: z.string(), hint: z.string().optional() }))
    .optional(),
  initial: z.boolean().optional(),
  placeholder: z.string().optional(),
  /** Why the previous answer was turned down. */
  problem: z.string().optional(),
});
export type PromptParams = z.infer<typeof promptParamsSchema>;
/** Null when the user dismisses the prompt. */
export const promptResultSchema = z.object({ value: z.union([z.string(), z.boolean(), z.null()]) });
export type PromptResult = z.infer<typeof promptResultSchema>;

/** Turns chunks of text into messages. A chunk may hold a part of a line, or many. */
export class LineDecoder {
  readonly #limit: number;
  #pending: string[] = [];
  #length = 0;

  constructor(limit = 64 * 1024 * 1024) {
    this.#limit = limit;
  }

  push(chunk: string): string[] {
    const parts = chunk.split('\n');
    const rest = parts.pop() ?? '';
    const lines = parts.map((part, index) => (index === 0 ? this.#take() + part : part));
    this.#pending.push(rest);
    this.#length += rest.length;
    if (this.#length > this.#limit) throw new Error(`A message is longer than ${this.#limit} characters.`);
    return lines.filter((line) => line.trim() !== '');
  }

  #take(): string {
    const text = this.#pending.join('');
    this.#pending = [];
    this.#length = 0;
    return text;
  }
}
