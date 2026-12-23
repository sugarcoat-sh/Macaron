import { onScopeDispose, ref, type ShallowRef, shallowRef, type WatchSource, watch } from 'vue';
import { backend } from './backend.ts';

export interface Query<T> {
  data: Readonly<ShallowRef<T | undefined>>;
  error: Readonly<ShallowRef<unknown>>;
  loading: Readonly<ShallowRef<boolean>>;
  reload(): Promise<void>;
}

/**
 * Loads something while a component shows it: when it appears, when `source` changes, and after the backend came back.
 * The previous data stays until there is new data, so that nothing flickers.
 */
export function useQuery<T>(load: (signal: AbortSignal) => Promise<T>, source?: WatchSource): Query<T> {
  const data = shallowRef<T>();
  const error = shallowRef<unknown>();
  const loading = ref(true);
  let controller: AbortController | undefined;

  const reload = async () => {
    controller?.abort();
    if (backend.state !== 'ready') return;
    const current = new AbortController();
    controller = current;
    loading.value = true;
    try {
      const result = await load(current.signal);
      if (controller !== current) return;
      data.value = result;
      error.value = undefined;
    } catch (reason) {
      if (controller !== current || current.signal.aborted) return;
      error.value = reason;
    }
    loading.value = false;
  };
  watch([() => backend.state, source ?? (() => undefined)], reload, { immediate: true });
  onScopeDispose(() => {
    const last = controller;
    controller = undefined;
    last?.abort();
  });
  return { data, error, loading, reload };
}
