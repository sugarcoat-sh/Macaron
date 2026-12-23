<script setup lang="ts">
import { LoaderCircle } from '@lucide/vue';

defineProps<{ label?: string }>();
</script>

<template>
  <div class="row muted" role="status">
    <LoaderCircle :size="15" class="spin" />
    <span>{{ label ?? 'Loading…' }}</span>
  </div>
</template>

<style scoped>
.row {
  padding: 12px 2px;
}
</style>
