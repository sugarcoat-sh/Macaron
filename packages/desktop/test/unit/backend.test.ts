import { expect, it, vi } from 'vitest';
import type { BackendEvent } from '../../src/native.ts';
import { backend, call, connect } from '../../src/state/backend.ts';

const native = vi.hoisted(() => ({
  listeners: [] as ((event: BackendEvent) => void)[],
  /** What each backend was sent. */
  sent: [] as { id: number; method: string }[][],
  /** Holds up what is sent while it is there. */
  held: undefined as Promise<void> | undefined,
}));

vi.mock('../../src/native.ts', () => ({
  startBackend: async (onEvent: (event: BackendEvent) => void) => {
    native.listeners.push(onEvent);
    native.sent.push([]);
  },
  sendToBackend: async (line: string) => {
    const message = JSON.parse(line);
    native.sent.at(-1)?.push(message);
    if (message.method === 'initialize') {
      const result = { protocolVersion: message.params.protocolVersion, version: '1.0.0', methods: [] };
      const text = `${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`;
      queueMicrotask(() => native.listeners.at(-1)?.({ type: 'message', text }));
    }
    await native.held;
  },
}));

it('does not pass on to a new backend what was meant for the one before', async () => {
  await connect();
  let release = () => {};
  native.held = new Promise((resolve) => {
    release = resolve;
  });
  const calls = [call('device.list', {}), call('app.list', {})];
  const ended = Promise.allSettled(calls);
  // The second one waits for the first one to be on its way.
  await vi.waitFor(() => expect(native.sent[0]).toHaveLength(2));
  native.listeners[0]?.({ type: 'exited', code: 1, diagnostics: '' });
  expect((await ended).map(({ status }) => status)).toEqual(['rejected', 'rejected']);
  native.held = undefined;
  const connected = connect();
  release();
  await connected;
  expect(backend.state).toBe('ready');
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(native.sent.map((messages) => messages.map(({ method }) => method))).toEqual([
    ['initialize', 'device.list'],
    ['initialize'],
  ]);
});
