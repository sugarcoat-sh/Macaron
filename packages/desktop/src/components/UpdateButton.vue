<script setup lang="ts">
import { computed } from 'vue';
import { update, updates } from '../state/updates.ts';

const label = computed(() => {
  switch (updates.state) {
    case 'downloading':
      return updates.percent === null ? 'Downloading…' : `Downloading ${updates.percent}%`;
    case 'installing':
      return 'Installing…';
    case 'ready':
      return 'Restart to update';
    default:
      return updates.installable ? 'Install and restart' : 'Download…';
  }
});
const busy = computed(() => updates.state !== 'idle' && updates.state !== 'ready');
</script>

<template>
  <button type="button" class="primary" :disabled="busy" @click="update">{{ label }}</button>
</template>
