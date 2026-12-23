<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{ error: unknown }>();
const emit = defineEmits<{ retry: [] }>();

const message = computed(() => (props.error instanceof Error ? props.error.message : String(props.error)));
const suggestion = computed(() => (props.error as { suggestion?: string }).suggestion);
</script>

<template>
  <div class="error" role="alert">
    <div class="spread">
      <p class="selectable">{{ message }}</p>
      <p v-if="suggestion" class="muted selectable">{{ suggestion }}</p>
    </div>
    <button type="button" @click="emit('retry')">Try again</button>
  </div>
</template>

<style scoped>
.error {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 11px 12px 11px 15px;
  border-radius: 10px;
  background: var(--red-soft);
}

p {
  overflow-wrap: anywhere;
}
</style>
