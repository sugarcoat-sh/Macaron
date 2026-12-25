/** Connected devices, kept up to date, and the one that is being worked with. */
import type { MethodResult } from '@sugarcoat.sh/macaron/rpc';
import { computed, reactive, ref, watch } from 'vue';
import { backend, call, stream } from './backend.ts';
import { notify } from './notices.ts';
import { isString, isStringList, stored } from './storage.ts';
import { perform } from './tasks.ts';

export type Device = MethodResult<'device.list'>['devices'][number];
export type DeviceStatus = Device['status'];

const connected = ref<Device[]>([]);
/**
 * Serial numbers of phones that the user disconnected. ADB connects to paired ones again by itself, and offers no way to prevent
 * that, so all that can be done is not to show them.
 */
const hidden = stored<string[]>('hiddenDevices', [], isStringList);
const isHidden = ({ connection, serial }: Device) =>
  connection === 'wifi' && serial !== null && hidden.value.includes(serial);

export const devices = reactive({
  list: computed(() => connected.value.filter((device) => !isHidden(device))),
  hidden: computed(() => connected.value.filter(isHidden)),
  loaded: false,
  error: undefined as unknown,
});

const selected = stored('device', '', isString);
/** Over Wi-Fi, the id changes from time to time. */
const selectedSerial = stored('deviceSerial', '', isString);

/** The device that was chosen, or else the best one there is. */
export const currentDevice = computed(
  () =>
    devices.list.find(({ id }) => id === selected.value) ??
    devices.list.find(({ serial }) => serial !== null && serial === selectedSerial.value) ??
    devices.list.find(({ status }) => status === 'ready') ??
    devices.list[0],
);

export function selectDevice(id: string): void {
  selected.value = id;
  selectedSerial.value = devices.list.find((device) => device.id === id)?.serial ?? '';
}

export function showDevice({ serial }: Pick<Device, 'serial'>): void {
  hidden.value = hidden.value.filter((entry) => entry !== serial);
}

/** Ends the connection over Wi-Fi. If ADB is going to connect again by itself, the device stays out of sight until the user connects. */
export async function disconnectDevice({ id, name, serial }: Device): Promise<void> {
  const result = await perform(
    'device.disconnect',
    { address: id },
    {
      title: `Disconnecting ${name}`,
      done: ({ reconnects }) => ({
        text: `Disconnected ${name}`,
        detail: reconnects ? 'It stays hidden here until you connect to it again.' : undefined,
      }),
      onStart: () => leaving.add(id),
    },
  );
  leaving.delete(id);
  if (result?.reconnects && serial !== null && !hidden.value.includes(serial))
    hidden.value = [...hidden.value, serial];
}

/** Being told that these were disconnected would be nothing new. */
const leaving = new Set<string>();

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
    connected.value = (await call('device.list', {}, { signal })).devices;
    devices.loaded = true;
    devices.error = undefined;
    await stream('device.watch', {}, (events) => events.forEach(apply), { signal });
  } catch (error) {
    if (!signal.aborted) devices.error = error;
  }
}

function apply({ type, device }: { type: 'connected' | 'changed' | 'disconnected'; device: Device }): void {
  const index = connected.value.findIndex(({ id }) => id === device.id);
  const previous = connected.value[index];
  if (type === 'disconnected') {
    if (!previous) return;
    connected.value.splice(index, 1);
    // The other connection of the same phone may have taken over.
    const remains = connected.value.some(({ serial }) => serial !== null && serial === previous.serial);
    if (!isHidden(previous) && !leaving.has(device.id) && !remains)
      notify({ kind: 'info', text: `${device.name} was disconnected` });
    return;
  }
  const known = previous ?? connected.value.find(({ serial }) => serial !== null && serial === device.serial);
  if (previous) connected.value[index] = device;
  else connected.value.push(device);
  if (isHidden(device)) return;
  // Starting emulators appear in the list. They are only worth a message once they can be used.
  if (device.status === 'ready' && known?.status !== 'ready')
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
