/** The connection to `macaron rpc`. */
import {
  type CallOptions,
  type MethodEvent,
  type MethodInput,
  type MethodName,
  type MethodResult,
  type Plan,
  RpcClient,
} from '@sugarcoat.sh/macaron/rpc';
import { reactive } from 'vue';
import { sendToBackend, startBackend } from '../native.ts';

/** A backend that ran for this long has not failed to start, so it is worth starting it again. */
const RESTART_AFTER_MS = 30_000;

export const backend = reactive({
  state: 'connecting' as 'connecting' | 'ready' | 'stopped',
  version: '',
  /** Why it stopped. */
  problem: '',
});

let client: RpcClient | undefined;

export async function connect(): Promise<void> {
  backend.state = 'connecting';
  backend.problem = '';
  const startedAt = Date.now();
  // Messages have to arrive in order, which separate calls into the native side do not promise.
  let queue = Promise.resolve();
  const current = new RpcClient((line) => {
    queue = queue
      // What still waits when the backend ends is not for the one that takes its place, where its number means another call.
      .then(() => (client === current && backend.state !== 'stopped' ? sendToBackend(line) : undefined))
      .catch((error) => stop(String(error)));
  });
  client = current;
  const stop = (problem: string) => {
    if (client !== current || backend.state === 'stopped') return;
    current.close();
    backend.state = 'stopped';
    backend.problem = problem;
  };
  try {
    await startBackend((event) => {
      if (event.type === 'exited') {
        const { code, diagnostics } = event;
        const again = client === current && Date.now() - startedAt > RESTART_AFTER_MS;
        stop(diagnostics || `It ended with exit code ${code ?? 'unknown'}.`);
        if (again) void connect();
        return;
      }
      try {
        current.receive(event.text);
      } catch (error) {
        stop(`It sent something that is not part of the protocol: ${error}`);
      }
    });
    const { version } = await current.initialize();
    if (client !== current) return;
    backend.version = version;
    backend.state = 'ready';
  } catch (error) {
    // When it ended, the reason was given above already.
    stop(error instanceof Error ? error.message : String(error));
  }
}

/** Lets go of the backend, which is about to be ended on purpose. */
export function disconnect(): void {
  client?.close();
  client = undefined;
  backend.state = 'connecting';
}

function ready(): RpcClient {
  if (!client) throw new Error('Not connected.');
  return client;
}

export function call<M extends MethodName>(
  method: M,
  input: MethodInput<M>,
  options?: CallOptions,
): Promise<MethodResult<M>> {
  return ready().call(method, input, options);
}

export function plan<M extends MethodName>(
  method: M,
  input: MethodInput<M>,
  options?: CallOptions,
): Promise<Plan> {
  return ready().plan(method, input, options);
}

export function stream<M extends MethodName>(
  method: M,
  input: MethodInput<M>,
  onEvents: (events: MethodEvent<M>[]) => void,
  options?: CallOptions,
): Promise<void> {
  return ready().stream(method, input, onEvents, options);
}
