<script setup lang="ts">
import { Camera, Play, Plus, Power, Smartphone, Upload } from '@lucide/vue';
import { computed } from 'vue';
import AppSpinner from '../components/AppSpinner.vue';
import EmptyState from '../components/EmptyState.vue';
import ErrorState from '../components/ErrorState.vue';
import PageLayout from '../components/PageLayout.vue';
import QueryState from '../components/QueryState.vue';
import StatusBadge from '../components/StatusBadge.vue';
import { chooseAndInstall, saveScreenshot, startEmulator, stopEmulator } from '../state/actions.ts';
import { call } from '../state/backend.ts';
import { currentDevice, devices, followDevices, selectDevice } from '../state/devices.ts';
import { go } from '../state/navigation.ts';
import { useQuery } from '../state/query.ts';

const {
  data: emulators,
  error: emulatorError,
  reload: reloadEmulators,
} = useQuery(
  (signal) => call('emulator.list', {}, { signal }),
  () => devices.list.map(({ id, status }) => id + status).join(),
);
const stopped = computed(() => emulators.value?.emulators.filter(({ running }) => !running) ?? []);
const {
  data: report,
  error: doctorError,
  reload: check,
} = useQuery((signal) => call('doctor', {}, { signal }));
const problems = computed(
  () => report.value?.checks.filter(({ status }) => status === 'fail' || status === 'warn') ?? [],
);
</script>

<template>
  <PageLayout title="Overview">
    <template #actions>
      <button type="button" @click="go('devices', 'connect')"><Plus :size="15" />Connect over Wi-Fi</button>
    </template>
    <div class="overview">
      <section class="stack">
        <h2>Devices</h2>
        <ErrorState v-if="devices.error" :error="devices.error" @retry="followDevices" />
        <AppSpinner v-else-if="!devices.loaded" label="Looking for devices…" />
        <ul v-else-if="devices.list.length > 0" class="panel list">
          <li v-for="device of devices.list" :key="device.id">
            <Smartphone :size="19" :stroke-width="1.6" class="muted" />
            <button type="button" class="plain name spread" :aria-label="`Use ${device.name}`" @click="selectDevice(device.id), go('devices')">
              <span class="ellipsis title">{{ device.name }}</span>
              <span class="muted ellipsis">
                {{ device.androidVersion ? `Android ${device.androidVersion}` : device.id
                }}{{ device.connection === 'wifi' ? ', Wi-Fi' : device.connection === 'usb' ? ', USB' : ', emulator' }}
              </span>
            </button>
            <span v-if="device.id === currentDevice?.id && devices.list.length > 1" class="badge">Current</span>
            <StatusBadge :status="device.status" />
            <template v-if="device.status === 'ready'">
              <button type="button" class="plain icon" title="Install app" aria-label="Install app" @click="chooseAndInstall(device.id)">
                <Upload :size="15" />
              </button>
              <button type="button" class="plain icon" title="Save screenshot" aria-label="Save screenshot" @click="saveScreenshot(device.id)">
                <Camera :size="15" />
              </button>
            </template>
            <button v-if="device.avd" type="button" class="plain icon" title="Stop" aria-label="Stop" @click="stopEmulator(device.avd)">
              <Power :size="15" />
            </button>
          </li>
        </ul>
        <div v-else class="panel">
          <EmptyState title="No device connected" text="Connect a phone with USB debugging turned on, or start an emulator." />
        </div>
      </section>

      <section class="stack">
        <h2>Emulators</h2>
        <QueryState :data="emulators" :error="emulatorError" @retry="reloadEmulators">
          <ul v-if="stopped.length > 0" class="panel list">
            <li v-for="emulator of stopped" :key="emulator.name">
              <div class="spread">
                <p class="ellipsis title">{{ emulator.displayName }}</p>
                <p class="muted">API {{ emulator.apiLevel ?? 'unknown' }}</p>
              </div>
              <button type="button" :disabled="!emulator.systemImageInstalled" @click="startEmulator(emulator.name)">
                <Play :size="13" />Start
              </button>
            </li>
          </ul>
          <p v-else-if="emulators?.emulators.length" class="muted">All of them are running.</p>
          <div v-else class="panel">
            <EmptyState title="No emulators yet">
              <button type="button" class="primary" @click="go('emulators', 'create')">Create one</button>
            </EmptyState>
          </div>
        </QueryState>
      </section>

      <section class="stack">
        <h2>This computer</h2>
        <QueryState :data="report" :error="doctorError" label="Checking…" @retry="check">
          <div class="panel">
            <p v-if="problems.length === 0" class="fine">Everything Android development needs is installed.</p>
            <ul v-else class="list">
              <li v-for="problem of problems" :key="problem.id">
                <div class="spread selectable">
                  <p>
                    <b :class="problem.status">{{ problem.title }}</b> {{ problem.message }}
                  </p>
                </div>
              </li>
              <li><span class="spread" /><button type="button" @click="go('settings')">Diagnostics</button></li>
            </ul>
          </div>
        </QueryState>
      </section>
    </div>
  </PageLayout>
</template>

<style scoped>
.overview {
  display: grid;
  gap: 26px;
  max-width: 860px;
}

.title {
  font-weight: 550;
}

.name {
  display: grid;
  justify-content: start;
  justify-items: start;
  gap: 0;
  padding: 2px 6px;
  text-align: left;
}

.name span {
  max-width: 100%;
}

.fine {
  padding: 13px 15px;
}

.fail {
  color: var(--red);
}

.warn {
  color: var(--amber);
}
</style>
