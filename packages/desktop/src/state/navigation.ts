import { computed, ref } from 'vue';

export const VIEWS = [
  'overview',
  'devices',
  'emulators',
  'applications',
  'logs',
  'files',
  'networking',
  'builds',
  'signing',
  'sdks',
  'settings',
] as const;
export type ViewName = (typeof VIEWS)[number];

const place = ref<{ view: ViewName; target?: string }>({ view: 'overview' });

export const currentView = computed(() => place.value.view);
/** What to show first in that view, such as the app whose logs to follow. */
export const viewTarget = computed(() => place.value.target);

export function go(view: ViewName, target?: string): void {
  place.value = { view, target };
}
