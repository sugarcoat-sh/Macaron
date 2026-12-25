<script setup lang="ts">
import { currentDevice, devices, selectDevice } from '../state/devices.ts';

/** Which device a page is about. The same choice as at the top left, where it is easy to miss. */
withDefaults(defineProps<{ label?: string; none?: string }>(), { label: 'Device', none: 'No device' });
</script>

<template>
  <select
    class="ellipsis"
    :aria-label="label"
    :title="currentDevice?.id"
    :disabled="devices.list.length === 0"
    :value="currentDevice?.id ?? ''"
    @change="selectDevice(($event.target as HTMLSelectElement).value)"
  >
    <option v-if="!currentDevice" value="">{{ none }}</option>
    <option v-for="device of devices.list" :key="device.id" :value="device.id">{{ device.name }}</option>
  </select>
</template>

<style scoped>
select {
  max-width: 220px;
}
</style>
