/** What the user started: progress, cancelling, and telling how it went. */
import {
  type CallOptions,
  type MethodInput,
  type MethodName,
  type MethodResult,
  type Progress,
  RpcCallError,
} from '@sugarcoat.sh/macaron/rpc';
import { reactive, readonly } from 'vue';
import { call, plan } from './backend.ts';
import { ask, confirmPlan } from './dialogs.ts';
import { type Notice, notify, notifyError } from './notices.ts';

export interface Task {
  id: number;
  title: string;
  progress: Progress | null;
  startedAt: number;
  cancelling: boolean;
  /** Ending it early is the normal way to finish it. */
  open: boolean;
}

const running = reactive(new Map<number, Task>());
const controllers = new Map<number, AbortController>();
let count = 0;

export const tasks = readonly(running);

export function cancelTask(id: number): void {
  const task = running.get(id);
  if (task) task.cancelling = true;
  controllers.get(id)?.abort();
}

type Message = string | Omit<Notice, 'id' | 'kind'>;

export interface PerformOptions<T> extends Pick<CallOptions, 'device' | 'onPrompt'> {
  /** Shown while it runs, such as "Installing demo.apk". */
  title: string;
  /** Shown once it is done. Without it, the change on the screen has to be enough. */
  done?: Message | ((result: T) => Message);
  /** Label of the button that confirms. Its presence means that the action destroys something. */
  confirm?: string;
  /** Shows a failure itself, instead of as a notice. */
  onError?: (error: unknown) => void;
  onStart?: (task: number) => void;
  /** The backend does not ask for what is missing, as the user has seen a form with all of it. */
  complete?: boolean;
  /** It goes on until the user ends it, which keeps what it did. */
  open?: boolean;
}

/** Runs something as a task. Resolves to undefined if it failed, was cancelled, or was not confirmed. */
export async function track<T>(
  { title, done, onError, onStart, onPrompt, complete, open = false }: PerformOptions<T>,
  work: (options: CallOptions) => Promise<T>,
): Promise<T | undefined> {
  const id = ++count;
  const controller = new AbortController();
  const { signal } = controller;
  controllers.set(id, controller);
  running.set(id, { id, title, progress: null, startedAt: Date.now(), cancelling: false, open });
  onStart?.(id);
  try {
    const result = await work({
      signal,
      onPrompt: complete ? undefined : (onPrompt ?? ((prompt) => ask(prompt, signal))),
      onProgress: (progress) => {
        const task = running.get(id);
        if (task) task.progress = progress;
      },
    });
    const message = typeof done === 'function' ? done(result) : done;
    if (message) notify({ kind: 'success', ...(typeof message === 'string' ? { text: message } : message) });
    return result;
  } catch (error) {
    if (error instanceof RpcCallError && error.code === 'OPERATION_CANCELLED') return undefined;
    if (onError) onError(error);
    else notifyError(error);
    return undefined;
  } finally {
    running.delete(id);
    controllers.delete(id);
  }
}

/** Calls a method as a task. What destroys something is described and has to be confirmed first. */
export async function perform<M extends MethodName>(
  method: M,
  input: MethodInput<M>,
  options: PerformOptions<MethodResult<M>>,
): Promise<MethodResult<M> | undefined> {
  const { device, confirm } = options;
  if (confirm) {
    try {
      if (!(await confirmPlan(await plan(method, input, { device }), confirm))) return undefined;
    } catch (error) {
      notifyError(error);
      return undefined;
    }
  }
  return track(options, (callOptions) =>
    call(method, input, { ...callOptions, device, confirmed: confirm !== undefined }),
  );
}
