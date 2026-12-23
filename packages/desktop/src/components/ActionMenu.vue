<script setup lang="ts">
import { Ellipsis } from '@lucide/vue';
import { nextTick, onScopeDispose, ref, useTemplateRef } from 'vue';

export interface MenuItem {
  label: string;
  run(): void;
  danger?: boolean;
  disabled?: boolean;
}

defineProps<{ items: MenuItem[]; label?: string }>();

const open = ref(false);
const root = useTemplateRef('root');
/** In the coordinates of the window, as lists would cut it off. */
const position = ref<Record<string, string>>({});

function close(event?: Event): void {
  if (event && root.value?.contains(event.target as Node)) return;
  open.value = false;
  window.removeEventListener('pointerdown', close, true);
  window.removeEventListener('scroll', close, true);
}

async function toggle(count: number): Promise<void> {
  if (open.value) return close();
  const box = root.value?.getBoundingClientRect();
  if (!box) return;
  const height = count * 30 + 10;
  const below = box.bottom + height + 8 < window.innerHeight;
  position.value = {
    right: `${window.innerWidth - box.right}px`,
    top: below ? `${box.bottom + 4}px` : `${Math.max(8, box.top - height - 4)}px`,
  };
  open.value = true;
  window.addEventListener('pointerdown', close, true);
  window.addEventListener('scroll', close, true);
  await nextTick();
  focus(0);
}

function buttons(): HTMLButtonElement[] {
  return [...(root.value?.querySelectorAll<HTMLButtonElement>('[role=menuitem]:not(:disabled)') ?? [])];
}

function focus(offset: number): void {
  const all = buttons();
  const index = all.indexOf(document.activeElement as HTMLButtonElement);
  all[(Math.max(index, 0) + offset + all.length) % all.length]?.focus();
}

function dismiss(): void {
  close();
  root.value?.querySelector('button')?.focus();
}

function choose(item: MenuItem): void {
  dismiss();
  item.run();
}

onScopeDispose(close);
</script>

<template>
  <div ref="root" class="menu" @keydown.down.prevent="focus(1)" @keydown.up.prevent="focus(-1)" @keydown.esc.stop="dismiss">
    <button
      type="button"
      class="plain icon"
      :aria-label="label ?? 'More actions'"
      aria-haspopup="menu"
      :aria-expanded="open"
      @click.stop="toggle(items.length)"
    >
      <Ellipsis :size="16" />
    </button>
    <div v-if="open" class="items" role="menu" :style="position">
      <button
        v-for="item of items"
        :key="item.label"
        type="button"
        role="menuitem"
        class="plain"
        :class="{ dangerous: item.danger }"
        :disabled="item.disabled"
        @click.stop="choose(item)"
      >
        {{ item.label }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.items {
  position: fixed;
  z-index: 20;
  display: grid;
  min-width: 170px;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--raised);
  box-shadow: var(--shadow);
}

.items button {
  justify-content: flex-start;
}

.dangerous {
  color: var(--red);
}
</style>
