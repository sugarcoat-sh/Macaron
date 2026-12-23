<script setup lang="ts" generic="T">
import AppSpinner from './AppSpinner.vue';
import ErrorState from './ErrorState.vue';

/** Shows data once there is some, and what is going on before that. */
defineProps<{ data: T | undefined; error: unknown; label?: string }>();
const emit = defineEmits<{ retry: [] }>();
defineSlots<{ default(props: { data: T }): unknown }>();
</script>

<template>
  <ErrorState v-if="error" :error="error" @retry="emit('retry')" />
  <slot v-else-if="data !== undefined" :data="data" />
  <AppSpinner v-else :label="label" />
</template>
