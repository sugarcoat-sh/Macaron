<script setup lang="ts">
import { Camera, Plus } from '@lucide/vue';
import { computed, ref } from 'vue';
import ActionMenu, { type MenuItem } from '../components/ActionMenu.vue';
import DeviceGate from '../components/DeviceGate.vue';
import DeviceScreen from '../components/DeviceScreen.vue';
import PageLayout from '../components/PageLayout.vue';
import QueryState from '../components/QueryState.vue';
import StatusBadge from '../components/StatusBadge.vue';
import WirelessDialog from '../components/WirelessDialog.vue';
import { formatBytes } from '../format.ts';
import { recordScreen, saveScreenshot } from '../state/actions.ts';
import { call } from '../state/backend.ts';
import {
  currentDevice,
  type Device,
  devices,
  disconnectDevice,
  followDevices,
  selectDevice,
  showDevice,
} from '../state/devices.ts';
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
            run: () => void disconnectDevice(device),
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
        <p v-for="device of devices.hidden" :key="device.id" class="row muted hidden">
          <span class="spread ellipsis">{{ device.name }}, disconnected</span>
          <button type="button" class="plain" @click="showDevice(device), selectDevice(device.id)">Use again</button>
        </p>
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

    <WirelessDialog v-if="connecting" @close="connecting = false" />
  </PageLayout>
</template>

<style scoped>
.columns {
  display: grid;
  flex: 1;
  grid-template-rows: minmax(0, 1fr);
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

.hidden {
  padding-left: 11px;
}

[aria-selected="true"] {
  background: var(--selected);
}
</style>
