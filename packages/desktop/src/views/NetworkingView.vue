<script setup lang="ts">
import { Plus, Trash2, Waypoints } from '@lucide/vue';
import { reactive } from 'vue';
import DeviceGate from '../components/DeviceGate.vue';
import DeviceSelect from '../components/DeviceSelect.vue';
import EmptyState from '../components/EmptyState.vue';
import PageLayout from '../components/PageLayout.vue';
import QueryState from '../components/QueryState.vue';
import { call } from '../state/backend.ts';
import { currentDevice } from '../state/devices.ts';
import { useQuery } from '../state/query.ts';
import { perform } from '../state/tasks.ts';

const { data, error, reload } = useQuery(
  async (signal) => {
    const device = currentDevice.value;
    return device?.status === 'ready'
      ? call('network.list', {}, { device: device.id, signal })
      : { rules: [] };
  },
  () => `${currentDevice.value?.id} ${currentDevice.value?.status}`,
);
const rule = reactive({ direction: 'reverse' as 'forward' | 'reverse', from: '', to: '' });

async function add(device: string): Promise<void> {
  const from = rule.from.trim();
  const to = rule.to.trim() || undefined;
  const options = { device, title: `Forwarding port ${from}` };
  const result =
    rule.direction === 'reverse'
      ? await perform('network.reverse', { devicePort: from, computerPort: to }, options)
      : await perform('network.forward', { computerPort: from, devicePort: to }, options);
  if (!result) return;
  rule.from = '';
  rule.to = '';
  await reload();
}

async function remove(device: string, direction: 'forward' | 'reverse', port: string): Promise<void> {
  await perform('network.remove', { direction, port }, { device, title: `Removing ${port}` });
  await reload();
}

/** `tcp:3000` is the usual case, and reads better as a port. */
const endpoint = (value: string) => value.replace(/^tcp:/, 'port ');
</script>

<template>
  <PageLayout title="Networking">
    <template #actions><DeviceSelect /></template>
    <DeviceGate v-slot="{ device }">
      <div class="stack networking">
        <form class="panel add" @submit.prevent="add(device.id)">
          <select v-model="rule.direction" aria-label="Direction">
            <option value="reverse">The device can reach this computer</option>
            <option value="forward">This computer can reach the device</option>
          </select>
          <label>
            {{ rule.direction === 'reverse' ? 'on its port' : 'on port' }}
            <input v-model="rule.from" class="mono" placeholder="3000" required size="6" />
          </label>
          <label>
            {{ rule.direction === 'reverse' ? 'which is port' : 'which is its port' }}
            <input v-model="rule.to" class="mono" :placeholder="rule.from || '3000'" size="6" />
            {{ rule.direction === 'reverse' ? 'here' : '' }}
          </label>
          <span class="spread" />
          <button type="submit" class="primary"><Plus :size="14" />Add</button>
        </form>
        <QueryState v-slot="{ data: { rules } }" :data="data" :error="error" @retry="reload">
          <EmptyState
            v-if="rules.length === 0"
            :icon="Waypoints"
            title="No ports are forwarded"
            text="With one, an app can use a server on this computer as localhost, for example."
          />
          <ul v-else class="panel list">
            <li v-for="entry of rules" :key="entry.direction + entry.computer + entry.device">
              <span class="spread">
                <template v-if="entry.direction === 'reverse'">
                  <b>{{ endpoint(entry.device) }}</b> on the device leads to <b>{{ endpoint(entry.computer) }}</b> here
                </template>
                <template v-else>
                  <b>{{ endpoint(entry.computer) }}</b> here leads to <b>{{ endpoint(entry.device) }}</b> on the device
                </template>
              </span>
              <button
                type="button"
                class="plain icon"
                title="Remove"
                aria-label="Remove"
                @click="remove(device.id, entry.direction, entry.direction === 'reverse' ? entry.device : entry.computer)"
              >
                <Trash2 :size="15" />
              </button>
            </li>
          </ul>
        </QueryState>
      </div>
    </DeviceGate>
  </PageLayout>
</template>

<style scoped>
.networking {
  max-width: 760px;
}

.add {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 10px;
  padding: 12px 14px;
}
</style>
