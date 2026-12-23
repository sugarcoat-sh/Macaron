/** Messages that appear in the corner for a while. */
import { reactive } from 'vue';

export interface Notice {
  id: number;
  kind: 'info' | 'success' | 'error';
  text: string;
  detail?: string;
  action?: { label: string; run(): void };
}

export const notices = reactive<Notice[]>([]);
let count = 0;

const SHOWN_MS = 5000;

/** Errors stay until they are dismissed. */
export function notify(notice: Omit<Notice, 'id'>): void {
  const id = ++count;
  notices.push({ ...notice, id });
  if (notices.length > 5) notices.shift();
  if (notice.kind !== 'error') setTimeout(() => dismiss(id), SHOWN_MS);
}

export function dismiss(id: number): void {
  const index = notices.findIndex((notice) => notice.id === id);
  if (index !== -1) notices.splice(index, 1);
}

export function notifyError(error: unknown, text?: string): void {
  const message = error instanceof Error ? error.message : String(error);
  const suggestion = (error as { suggestion?: string }).suggestion;
  notify({
    kind: 'error',
    text: text ?? message,
    detail: [text && message, suggestion].filter(Boolean).join('\n') || undefined,
  });
}
