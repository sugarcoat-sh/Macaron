/** Everything the frontend needs from outside of the web view. Tests replace this module. */
import { Channel, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { open, save } from '@tauri-apps/plugin-dialog';
import { openUrl, revealItemInDir } from '@tauri-apps/plugin-opener';

export type BackendEvent =
  { type: 'message'; text: string } | { type: 'exited'; code: number | null; diagnostics: string };

export async function startBackend(onEvent: (event: BackendEvent) => void): Promise<void> {
  const events = new Channel<BackendEvent>();
  events.onmessage = onEvent;
  await invoke('backend_start', { events });
}

export async function sendToBackend(message: string): Promise<void> {
  await invoke('backend_send', { message });
}

export interface Filter {
  name: string;
  extensions: string[];
}

export async function pickFiles(title: string, filters: Filter[] = []): Promise<string[]> {
  return (await open({ title, filters, multiple: true })) ?? [];
}

export async function pickFile(title: string, filters: Filter[] = []): Promise<string | null> {
  return open({ title, filters });
}

export async function pickDirectory(title: string): Promise<string | null> {
  return open({ title, directory: true });
}

/** Asks before replacing a file. */
export async function pickTarget(
  title: string,
  name: string,
  filters: Filter[] = [],
): Promise<string | null> {
  return save({ title, defaultPath: name, filters });
}

/** Shows a file in the file manager. */
export async function reveal(path: string): Promise<void> {
  await revealItemInDir(path);
}

/** Opens a page in the browser. Only those of developer.android.com are allowed. */
export async function openPage(url: string): Promise<void> {
  await openUrl(url);
}

export type DropEvent = { type: 'over' } | { type: 'leave' } | { type: 'drop'; paths: string[] };

/** Files dragged into the window. Browsers do not tell where such files are, but Tauri does. */
export async function onDrop(listener: (event: DropEvent) => void): Promise<() => void> {
  return getCurrentWebview().onDragDropEvent(({ payload }) => {
    if (payload.type === 'drop') listener({ type: 'drop', paths: payload.paths });
    else listener({ type: payload.type === 'leave' ? 'leave' : 'over' });
  });
}

/** Settings, in the menu that applications have on macOS. */
export async function onOpenSettings(listener: () => void): Promise<() => void> {
  return listen('open-settings', listener);
}
