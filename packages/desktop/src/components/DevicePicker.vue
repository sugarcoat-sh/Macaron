<script setup lang="ts">
import { ChevronsUpDown, Smartphone } from '@lucide/vue';
import { backend } from '../state/backend.ts';
import { currentDevice, devices, selectDevice } from '../state/devices.ts';
import StatusBadge from './StatusBadge.vue';
</script>

<template>
  <!-- A native menu, so that it works like every other one on this computer. -->
  <label class="picker" :class="{ empty: !currentDevice }">
    <Smartphone :size="18" :stroke-width="1.7" />
    <span class="spread">
      <span class="name ellipsis">{{ currentDevice?.name ?? (backend.state === 'connecting' ? 'Starting…' : 'No device') }}</span>
      <StatusBadge v-if="currentDevice" :status="currentDevice.status" />
    </span>
    <ChevronsUpDown v-if="devices.list.length > 1" :size="14" />
    <select
      v-if="devices.list.length > 1"
      aria-label="Current device"
      :value="currentDevice?.id"
      @change="selectDevice(($event.target as HTMLSelectElement).value)"
    >
      <option v-for="device of devices.list" :key="device.id" :value="device.id">{{ device.name }} ({{ device.id }})</option>
    </select>
  </label>
</template>

<style scoped>
.picker {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 62px;
  padding: 8px 14px;
}

.name {
  display: block;
  font-weight: 600;
}

.empty {
  color: var(--muted);
}

.status {
  font-size: 12px;
}

select {
  position: absolute;
  inset: 6px 8px;
  opacity: 0;
}

.picker:has(select:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: -4px;
}
</style>
