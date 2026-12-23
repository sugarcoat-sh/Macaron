/** What happens to files that are dropped on the window. The view that is shown can have its own idea. */
import { onScopeDispose, ref, shallowRef } from 'vue';
import { onDrop } from '../native.ts';
import { INSTALLABLE, installApps } from './actions.ts';
import { currentDevice } from './devices.ts';
import { notify } from './notices.ts';

export interface DropTarget {
  label: string;
  drop(paths: string[]): void;
}

const target = shallowRef<() => DropTarget | undefined>();
export const dragging = ref(false);

const installs: DropTarget = {
  label: 'Drop to install',
  drop: (paths) => {
    if (paths.every((path) => INSTALLABLE.test(path))) void installApps(paths);
    else notify({ kind: 'error', text: 'Only .apk, .aab and .apks files can be installed.' });
  },
};

export const dropTarget = (): DropTarget | undefined =>
  target.value?.() ?? (currentDevice.value?.status === 'ready' ? installs : undefined);

export function useDrop(get: () => DropTarget | undefined): void {
  target.value = get;
  onScopeDispose(() => {
    if (target.value === get) target.value = undefined;
  });
}

export function listenForDrops(): Promise<() => void> {
  return onDrop((event) => {
    dragging.value = event.type === 'over';
    if (event.type === 'drop') dropTarget()?.drop(event.paths);
  });
}
