<script setup lang="ts">
import { computed } from 'vue';
import { type DeviceStatus, STATUS_LABELS } from '../state/devices.ts';

const props = defineProps<{ status: DeviceStatus | 'stopped' }>();
const label = computed(() => (props.status === 'stopped' ? 'Stopped' : STATUS_LABELS[props.status]));
</script>

<template>
  <span class="status" :class="status"><i />{{ label }}</span>
</template>

<style scoped>
.status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--amber);
  white-space: nowrap;
}

i {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentcolor;
}

.ready {
  color: var(--green);
}

.stopped,
.offline,
.disconnected {
  color: var(--muted);
}
</style>
