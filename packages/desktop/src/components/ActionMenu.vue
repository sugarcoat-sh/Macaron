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
const trigger = useTemplateRef('trigger');
/** Not inside of what it belongs to: a list would cut it off, and move it along with its rows. */
const menu = useTemplateRef('menu');
const position = ref<Record<string, string>>({});

const CLOSED_BY = ['pointerdown', 'scroll', 'resize'];

function close(event?: Event): void {
  const target = event?.target;
  if (target instanceof Node && (trigger.value?.contains(target) || menu.value?.contains(target))) return;
  open.value = false;
  for (const name of CLOSED_BY) window.removeEventListener(name, close, true);
}

async function toggle(): Promise<void> {
  if (open.value) return close();
  open.value = true;
  for (const name of CLOSED_BY) window.addEventListener(name, close, true);
  await nextTick();
  const box = trigger.value?.getBoundingClientRect();
  const height = menu.value?.offsetHeight;
  if (!box || height === undefined) return;
  const below = box.bottom + 4 + height + 8 <= window.innerHeight;
  position.value = {
    right: `${window.innerWidth - box.right}px`,
    top: `${below ? box.bottom + 4 : Math.max(8, box.top - height - 4)}px`,
  };
  focus(0);
}

function buttons(): HTMLButtonElement[] {
  return [...(menu.value?.querySelectorAll<HTMLButtonElement>('[role=menuitem]:not(:disabled)') ?? [])];
}

function focus(offset: number): void {
  const all = buttons();
  const index = all.indexOf(document.activeElement as HTMLButtonElement);
  all[(Math.max(index, 0) + offset + all.length) % all.length]?.focus();
}

function dismiss(): void {
  close();
  trigger.value?.focus();
}

function choose(item: MenuItem): void {
  dismiss();
  item.run();
}

onScopeDispose(close);
</script>

<template>
  <button
    ref="trigger"
    type="button"
    class="plain icon"
    :aria-label="label ?? 'More actions'"
    aria-haspopup="menu"
    :aria-expanded="open"
    @click.stop="toggle"
  >
    <Ellipsis :size="16" />
  </button>
  <Teleport to="body">
    <div
      v-if="open"
      ref="menu"
      class="items"
      role="menu"
      :style="position"
      @keydown.down.prevent="focus(1)"
      @keydown.up.prevent="focus(-1)"
      @keydown.esc.stop="dismiss"
      @keydown.tab="dismiss"
    >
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
  </Teleport>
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
