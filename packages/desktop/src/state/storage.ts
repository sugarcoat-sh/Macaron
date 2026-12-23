/** Preferences of this window. What the command line needs to know as well is in the configuration of Macaron. */
import { type Ref, ref, watch } from 'vue';

export function stored<T>(name: string, initial: T, valid: (value: unknown) => value is T): Ref<T> {
  const key = `macaron.${name}`;
  const value = ref(initial) as Ref<T>;
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (valid(saved)) value.value = saved;
  } catch {
    // Not worth more than starting afresh.
  }
  watch(value, (next) => localStorage.setItem(key, JSON.stringify(next)), { deep: true, flush: 'sync' });
  return value;
}

export const isString = (value: unknown): value is string => typeof value === 'string';
export const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isString);
