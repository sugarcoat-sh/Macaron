<script setup lang="ts">
import { onMounted, useTemplateRef } from 'vue';

defineProps<{ title: string; width?: number }>();
const emit = defineEmits<{ close: []; submit: [] }>();
defineSlots<{ default(): unknown; footer(): unknown }>();

const dialog = useTemplateRef('dialog');
onMounted(() => {
  dialog.value?.showModal();
  // Browsers focus the first thing there is. If that is a button, pressing Enter by accident must not press it.
  if (document.activeElement instanceof HTMLButtonElement) dialog.value?.focus();
});
</script>

<template>
  <dialog ref="dialog" tabindex="-1" :style="{ width: `${width ?? 440}px` }" @cancel.prevent="emit('close')">
    <form @submit.prevent="emit('submit')">
      <h2>{{ title }}</h2>
      <div class="body stack"><slot /></div>
      <footer><slot name="footer" /></footer>
    </form>
  </dialog>
</template>

<style scoped>
dialog {
  outline: 0;
  max-width: calc(100vw - 48px);
  max-height: calc(100vh - 48px);
  padding: 0;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface);
  color: var(--text);
  box-shadow: var(--shadow);
}

dialog::backdrop {
  background: rgb(10 20 15 / 35%);
}

form {
  display: flex;
  flex-direction: column;
  max-height: calc(100vh - 50px);
}

h2 {
  padding: 18px 20px 0;
  font-size: 15px;
  -webkit-user-select: text;
  user-select: text;
}

.body {
  padding: 14px 20px 4px;
  overflow-y: auto;
}

footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 16px 20px 18px;
}
</style>
