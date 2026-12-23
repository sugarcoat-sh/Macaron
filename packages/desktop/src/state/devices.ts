/** Connected devices, kept up to date, and the one that is being worked with. */
import type { MethodResult } from '@sugarcoat.sh/macaron/rpc';
import { computed, reactive, watch } from 'vue';
import { backend, call, stream } from './backend.ts';
import { notify } from './notices.ts';
import { isString, stored } from './storage.ts';

export type Device = MethodResult<'device.list'>['devices'][number];
export type DeviceStatus = Device['status'];

export const devices = reactive({
  list: [] as Device[],
  loaded: false,
  error: undefined as unknown,
});

const selected = stored('device', '', isString);

/** The device that was chosen, or else the best one there is. */
export const currentDevice = computed(
  () =>
    devices.list.find(({ id }) => id === selected.value) ??
    devices.list.find(({ status }) => status === 'ready') ??
    devices.list[0],
);

export function selectDevice(id: string): void {
  selected.value = id;
}

export const STATUS_LABELS: Record<DeviceStatus, string> = {
  ready: 'Ready',
  booting: 'Starting',
  offline: 'Offline',
  unauthorized: 'Not authorised',
  'no-permissions': 'No permission',
  recovery: 'Recovery',
  disconnected: 'Disconnected',
  unknown: 'Unknown',
};

let following: AbortController | undefined;

export async function followDevices(): Promise<void> {
  following?.abort();
  const controller = new AbortController();
  following = controller;
  const { signal } = controller;
  try {
    devices.list = (await call('device.list', {}, { signal })).devices;
    devices.loaded = true;
    devices.error = undefined;
    await stream('device.watch', {}, (events) => events.forEach(apply), { signal });
  } catch (error) {
    if (!signal.aborted) devices.error = error;
  }
}

function apply({ type, device }: { type: 'connected' | 'changed' | 'disconnected'; device: Device }): void {
  const index = devices.list.findIndex(({ id }) => id === device.id);
  const previous = devices.list[index];
  if (type === 'disconnected') {
    if (!previous) return;
    devices.list.splice(index, 1);
    notify({ kind: 'info', text: `${device.name} was disconnected` });
    return;
  }
  if (previous) devices.list[index] = device;
  else devices.list.push(device);
  // Starting emulators appear in the list. They are only worth a message once they can be used.
  if (device.status === 'ready' && previous?.status !== 'ready')
    notify({ kind: 'info', text: `${device.name} is ready` });
  if (device.status === 'unauthorized' && previous?.status !== 'unauthorized')
    notify({
      kind: 'info',
      text: `${device.name} asks for permission`,
      detail: 'Unlock it and allow USB debugging.',
    });
}

watch(
  () => backend.state,
  (state) => {
    if (state === 'ready') void followDevices();
    else if (state === 'stopped') following?.abort();
  },
);
