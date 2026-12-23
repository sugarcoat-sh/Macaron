<script setup lang="ts">
import type { Component } from 'vue';

defineProps<{ icon?: Component; title: string; text?: string }>();
defineSlots<{ default?(): unknown }>();
</script>

<template>
  <div class="empty">
    <component :is="icon" v-if="icon" :size="30" :stroke-width="1.4" class="muted" />
    <h2>{{ title }}</h2>
    <p v-if="text" class="muted">{{ text }}</p>
    <div class="row"><slot /></div>
  </div>
</template>

<style scoped>
.empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  max-width: 420px;
  margin: 0 auto;
  padding: 56px 16px;
  text-align: center;
}

.row {
  flex-wrap: wrap;
  justify-content: center;
  margin-top: 8px;
}
</style>
