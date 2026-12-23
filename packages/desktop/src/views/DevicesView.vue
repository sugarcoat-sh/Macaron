<script setup lang="ts">
import { Camera, Plus } from '@lucide/vue';
import { computed, ref } from 'vue';
import ActionMenu, { type MenuItem } from '../components/ActionMenu.vue';
import AppModal from '../components/AppModal.vue';
import DeviceGate from '../components/DeviceGate.vue';
import DeviceScreen from '../components/DeviceScreen.vue';
import PageLayout from '../components/PageLayout.vue';
import QueryState from '../components/QueryState.vue';
import StatusBadge from '../components/StatusBadge.vue';
import { formatBytes } from '../format.ts';
import { recordScreen, saveScreenshot } from '../state/actions.ts';
import { call } from '../state/backend.ts';
import { currentDevice, type Device, devices, followDevices, selectDevice } from '../state/devices.ts';
import { askText } from '../state/dialogs.ts';
import { viewTarget } from '../state/navigation.ts';
import { useQuery } from '../state/query.ts';
import { perform } from '../state/tasks.ts';

const { data, error, reload } = useQuery(
  async (signal) => {
    const device = currentDevice.value;
    return device?.status === 'ready'
      ? (await call('device.info', {}, { device: device.id, signal })).device
      : undefined;
  },
  () => `${currentDevice.value?.id} ${currentDevice.value?.status}`,
);

const connecting = ref(viewTarget.value === 'connect');
const address = ref('');
const pairing = ref(false);
const pairingAddress = ref('');

async function connect(): Promise<void> {
  // The code that the device shows is asked for by the backend.
  if (pairing.value) {
    const paired = await perform(
      'device.pair',
      { address: pairingAddress.value.trim() },
      { title: `Pairing ${pairingAddress.value}`, done: 'Paired' },
    );
    if (!paired) return;
    pairing.value = false;
  }
  const result = await perform(
    'device.connect',
    { address: address.value.trim() },
    { title: `Connecting to ${address.value}` },
  );
  if (!result) return;
  selectDevice(result.device.id);
  connecting.value = false;
}

async function rename(device: Device): Promise<void> {
  const alias = await askText(`New name for ${device.name}`, 'test-phone');
  if (alias) await setAlias(device, alias);
}

async function setAlias(device: Device, alias: string, remove = false): Promise<void> {
  await perform('device.alias', { alias, target: device.id, remove }, { title: `Renaming ${device.name}` });
  // The name is only known to Macaron, so the device does not report the change.
  void followDevices();
}

function reboot(device: Device, target: 'system' | 'recovery' | 'bootloader'): void {
  void perform('device.reboot', { target }, { device: device.id, title: `Restarting ${device.name}` });
}

const actions = computed<MenuItem[]>(() => {
  const device = currentDevice.value;
  if (!device) return [];
  const ready = device.status === 'ready';
  return [
    { label: 'Rename…', run: () => void rename(device) },
    ...(device.alias
      ? [{ label: 'Remove name', run: () => void setAlias(device, device.alias ?? '', true) }]
      : []),
    {
      label: 'Use on the command line too',
      run: () =>
        void perform(
          'device.use',
          { target: device.id },
          { title: 'Choosing the device', done: `Commands use ${device.name} now` },
        ),
    },
    { label: 'Record the screen…', run: () => void recordScreen(device.id), disabled: !ready },
    {
      label: 'Open in scrcpy',
      run: () =>
        void perform('screen.mirror', {}, { device: device.id, title: `Showing ${device.name}`, open: true }),
      disabled: !ready,
    },
    { label: 'Restart', run: () => reboot(device, 'system'), disabled: !ready },
    { label: 'Restart to recovery', run: () => reboot(device, 'recovery'), disabled: !ready },
    ...(device.kind === 'physical'
      ? [{ label: 'Restart to bootloader', run: () => reboot(device, 'bootloader'), disabled: !ready }]
      : []),
    ...(device.connection === 'wifi'
      ? [
          {
            label: 'Disconnect',
            run: () => void perform('device.disconnect', { address: device.id }, { title: 'Disconnecting' }),
          },
        ]
      : []),
  ];
});
</script>

<template>
  <PageLayout title="Devices" fill>
    <template #actions>
      <button v-if="currentDevice?.status === 'ready'" type="button" @click="saveScreenshot()"><Camera :size="15" />Screenshot</button>
      <button type="button" @click="connecting = true"><Plus :size="15" />Connect over Wi-Fi</button>
      <ActionMenu v-if="currentDevice" :items="actions" label="Device actions" />
    </template>
    <div class="columns">
      <div class="side stack">
        <ul v-if="devices.list.length > 0" class="devices" role="listbox" aria-label="Devices">
          <li v-for="device of devices.list" :key="device.id">
            <button
              type="button"
              class="plain"
              role="option"
              :aria-selected="device.id === currentDevice?.id"
              @click="selectDevice(device.id)"
            >
              <span class="spread ellipsis">{{ device.name }}</span><StatusBadge :status="device.status" />
            </button>
          </li>
        </ul>
        <DeviceGate>
          <QueryState v-slot="{ data: info }" :data="data" :error="error" @retry="reload">
            <dl class="facts">
              <dt>Model</dt>
              <dd>{{ [info.manufacturer, info.model].filter(Boolean).join(' ') || 'Unknown' }}</dd>
              <dt>Android</dt>
              <dd>{{ info.androidVersion }} (API {{ info.apiLevel }})</dd>
              <dt>Serial</dt>
              <dd class="mono">{{ info.id }}</dd>
              <dt>Architecture</dt>
              <dd>{{ info.abis.join(', ') }}</dd>
              <template v-if="info.screen">
                <dt>Screen</dt>
                <dd>{{ info.screen.width }} × {{ info.screen.height }}{{ info.screen.density ? `, ${info.screen.density} dpi` : '' }}</dd>
              </template>
              <template v-if="info.battery">
                <dt>Battery</dt>
                <dd>{{ info.battery.level }}%{{ info.battery.charging ? ', charging' : '' }}</dd>
              </template>
              <template v-if="info.storage">
                <dt>Storage</dt>
                <dd>{{ formatBytes(info.storage.availableBytes) }} free of {{ formatBytes(info.storage.totalBytes) }}</dd>
              </template>
              <dt>Build</dt>
              <dd class="mono">{{ info.buildFingerprint }}</dd>
            </dl>
          </QueryState>
        </DeviceGate>
      </div>
      <DeviceScreen v-if="currentDevice?.status === 'ready'" :key="currentDevice.id" :device="currentDevice.id" />
    </div>

    <AppModal v-if="connecting" title="Connect over Wi-Fi" @close="connecting = false" @submit="connect">
      <p class="muted">
        On the device, turn on “Wireless debugging” in the developer options. Its page shows the address. Both have to be in the same network.
      </p>
      <label class="field">
        <span>Address</span>
        <input v-model="address" class="mono" placeholder="192.168.1.20:37099" required autofocus />
      </label>
      <label class="check"><input v-model="pairing" type="checkbox" />This computer is not paired with it yet</label>
      <label v-if="pairing" class="field">
        <span>Address for pairing</span>
        <input v-model="pairingAddress" class="mono" placeholder="192.168.1.20:41231" required />
        <small>Choose “Pair device with pairing code” there. The address differs from the one above.</small>
      </label>
      <template #footer>
        <button type="button" @click="connecting = false">Cancel</button>
        <button type="submit" class="primary">{{ pairing ? 'Pair and connect' : 'Connect' }}</button>
      </template>
    </AppModal>
  </PageLayout>
</template>

<style scoped>
.columns {
  display: grid;
  flex: 1;
  grid-template-columns: minmax(230px, 340px) minmax(0, 1fr);
  gap: 28px;
  min-height: 0;
}

.side {
  gap: 20px;
  padding-bottom: 20px;
  overflow-y: auto;
}

.devices button {
  width: 100%;
  min-height: 34px;
  text-align: left;
}

[aria-selected="true"] {
  background: var(--selected);
}
</style>
