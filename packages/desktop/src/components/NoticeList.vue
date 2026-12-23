<script setup lang="ts">
import { CircleAlert, CircleCheck, Info, X } from '@lucide/vue';
import { dismiss, notices } from '../state/notices.ts';

const ICONS = { info: Info, success: CircleCheck, error: CircleAlert };
</script>

<template>
  <div class="notices" aria-live="polite">
    <div v-for="notice of notices" :key="notice.id" class="notice" :class="notice.kind">
      <component :is="ICONS[notice.kind]" :size="16" class="kind" />
      <div class="spread selectable">
        <p>{{ notice.text }}</p>
        <p v-if="notice.detail" class="muted detail">{{ notice.detail }}</p>
      </div>
      <button v-if="notice.action" type="button" @click="notice.action.run(), dismiss(notice.id)">
        {{ notice.action.label }}
      </button>
      <button type="button" class="plain icon" aria-label="Dismiss" @click="dismiss(notice.id)"><X :size="14" /></button>
    </div>
  </div>
</template>

<style scoped>
.notices {
  position: fixed;
  right: 16px;
  bottom: 16px;
  z-index: 30;
  display: grid;
  gap: 8px;
  width: 360px;
}

.notice {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 9px 8px 9px 13px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--raised);
  box-shadow: var(--shadow);
}

.kind {
  flex: none;
  margin-top: 6px;
}

.success .kind {
  color: var(--green);
}

.error .kind {
  color: var(--red);
}

.selectable {
  padding: 4px 0;
  overflow-wrap: anywhere;
}

.detail {
  max-height: 160px;
  overflow-y: auto;
  white-space: pre-wrap;
}
</style>
