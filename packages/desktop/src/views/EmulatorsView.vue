<script setup lang="ts">
import { MonitorSmartphone, Play, Plus, Square } from '@lucide/vue';
import type { MethodResult } from '@sugarcoat.sh/macaron/rpc';
import { ref } from 'vue';
import ActionMenu, { type MenuItem } from '../components/ActionMenu.vue';
import EmptyState from '../components/EmptyState.vue';
import EmulatorForm from '../components/EmulatorForm.vue';
import PageLayout from '../components/PageLayout.vue';
import QueryState from '../components/QueryState.vue';
import StatusBadge from '../components/StatusBadge.vue';
import { formatBytes } from '../format.ts';
import { showFile, startEmulator, stopEmulator } from '../state/actions.ts';
import { call } from '../state/backend.ts';
import { devices, selectDevice } from '../state/devices.ts';
import { askText } from '../state/dialogs.ts';
import { go, viewTarget } from '../state/navigation.ts';
import { useQuery } from '../state/query.ts';
import { perform, tasks } from '../state/tasks.ts';

type Emulator = MethodResult<'emulator.list'>['emulators'][number];

const { data, error, reload } = useQuery(
  (signal) => call('emulator.list', {}, { signal }),
  () => devices.list.map(({ id, status }) => id + status).join(),
);
/** The emulator to change, or null for a new one. */
const form = ref<Emulator | null | undefined>(viewTarget.value === 'create' ? null : undefined);

const SERVICES = { none: '', 'google-apis': 'Google APIs', 'google-play': 'Google Play', other: '' };

function describe({ apiLevel, abi, services, ramMb, storageMb }: Emulator): string {
  return [
    `API ${apiLevel ?? 'unknown'}`,
    SERVICES[services],
    abi,
    ramMb && `${formatBytes(ramMb * 1024 ** 2)} memory`,
    storageMb && `${formatBytes(storageMb * 1024 ** 2)} storage`,
  ]
    .filter(Boolean)
    .join(', ');
}

const status = (emulator: Emulator) =>
  emulator.running ? (devices.list.find(({ avd }) => avd === emulator.name)?.status ?? 'booting') : 'stopped';
const starting = ({ name }: Emulator) =>
  [...tasks.values()].some(({ title }) => title === `Starting ${name}`);

async function change(action: Promise<unknown>): Promise<void> {
  await action;
  await reload();
}

async function clone({ name }: Emulator): Promise<void> {
  const newName = await askText(`Name of the copy of ${name}`, `${name}-copy`);
  if (newName) await change(perform('emulator.clone', { name, newName }, { title: `Copying ${name}` }));
}

const actions = (emulator: Emulator): MenuItem[] => {
  const { name, running } = emulator;
  return [
    running
      ? {
          label: 'Restart',
          run: () => void perform('emulator.restart', { name, wait: true }, { title: `Restarting ${name}` }),
        }
      : {
          label: 'Start without snapshot',
          run: () => void startEmulator(name, { coldBoot: true }),
          disabled: !emulator.systemImageInstalled,
        },
    {
      label: 'Change hardware…',
      disabled: running,
      run: () => {
        form.value = emulator;
      },
    },
    { label: 'Copy…', run: () => void clone(emulator), disabled: running },
    { label: 'Show files', run: () => void showFile(emulator.path) },
    {
      label: 'Erase…',
      danger: true,
      disabled: running,
      run: () =>
        void change(
          perform(
            'emulator.reset',
            { name },
            { title: `Erasing ${name}`, confirm: 'Erase', done: `Erased ${name}` },
          ),
        ),
    },
    {
      label: 'Delete…',
      danger: true,
      disabled: running,
      run: () =>
        void change(
          perform(
            'emulator.delete',
            { name },
            { title: `Deleting ${name}`, confirm: 'Delete', done: `Deleted ${name}` },
          ),
        ),
    },
  ];
};

function use(emulator: Emulator): void {
  if (emulator.deviceId) selectDevice(emulator.deviceId);
  go('devices');
}
</script>

<template>
  <PageLayout title="Emulators">
    <template #actions>
      <button type="button" class="primary" @click="form = null"><Plus :size="15" />New emulator</button>
    </template>
    <QueryState v-slot="{ data: { emulators } }" :data="data" :error="error" @retry="reload">
      <EmptyState v-if="emulators.length === 0" :icon="MonitorSmartphone" title="No emulators yet" text="An emulator is a phone in a window.">
        <button type="button" class="primary" @click="form = null">Create one</button>
      </EmptyState>
      <ul v-else class="panel list">
        <li v-for="emulator of emulators" :key="emulator.name">
          <div class="spread">
            <p class="ellipsis name" :title="emulator.name">{{ emulator.displayName }}</p>
            <p v-if="emulator.systemImageInstalled" class="muted ellipsis">{{ describe(emulator) }}</p>
            <p v-else class="missing">
              Its system image is missing.
              <button type="button" class="plain" @click="go('sdks', emulator.systemImage ?? undefined)">Install it</button>
            </p>
          </div>
          <StatusBadge :status="status(emulator)" />
          <template v-if="emulator.running">
            <button type="button" @click="use(emulator)">Show</button>
            <button type="button" @click="stopEmulator(emulator.name)"><Square :size="12" />Stop</button>
          </template>
          <button
            v-else
            type="button"
            :disabled="starting(emulator) || !emulator.systemImageInstalled"
            @click="startEmulator(emulator.name)"
          >
            <Play :size="13" />Start
          </button>
          <ActionMenu :items="actions(emulator)" :label="`Actions for ${emulator.name}`" />
        </li>
      </ul>
    </QueryState>
    <EmulatorForm v-if="form !== undefined" :emulator="form" @close="form = undefined" @saved="(form = undefined), reload()" />
  </PageLayout>
</template>

<style scoped>
.name {
  font-weight: 550;
}

.missing {
  color: var(--amber);
}

.missing button {
  min-height: 0;
  padding: 0 4px;
  text-decoration: underline;
}

.status {
  min-width: 76px;
}
</style>
