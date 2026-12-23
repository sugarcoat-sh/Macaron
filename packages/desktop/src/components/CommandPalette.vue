<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useTemplateRef, watch } from 'vue';
import {
  chooseAndInstall,
  launchApp,
  recordScreen,
  saveScreenshot,
  startEmulator,
  stopEmulator,
} from '../state/actions.ts';
import { call } from '../state/backend.ts';
import { currentDevice, devices, selectDevice } from '../state/devices.ts';
import { go, VIEWS } from '../state/navigation.ts';
import { useQuery } from '../state/query.ts';
import { THEMES, theme } from '../state/theme.ts';

interface Entry {
  label: string;
  hint: string;
  run(): void;
}

const emit = defineEmits<{ close: [] }>();

const text = ref('');
const active = ref(0);
const dialog = useTemplateRef('dialog');
const input = useTemplateRef('input');
const emulators = useQuery((signal) => call('emulator.list', {}, { signal }));
const apps = useQuery(async (signal) =>
  currentDevice.value?.status === 'ready'
    ? call('app.list', {}, { device: currentDevice.value.id, signal })
    : { apps: [] },
);

const entries = computed<Entry[]>(() => {
  const device = currentDevice.value;
  const ready = device?.status === 'ready' ? device : undefined;
  return [
    ...(ready
      ? [
          { label: 'Install app…', hint: ready.name, run: () => void chooseAndInstall() },
          { label: 'Take screenshot…', hint: ready.name, run: () => void saveScreenshot() },
          { label: 'Record the screen…', hint: ready.name, run: () => void recordScreen() },
        ]
      : []),
    ...(emulators.data.value?.emulators ?? []).map(({ name, running }) =>
      running
        ? { label: `Stop ${name}`, hint: 'Emulator', run: () => void stopEmulator(name) }
        : { label: `Start ${name}`, hint: 'Emulator', run: () => void startEmulator(name) },
    ),
    ...devices.list
      .filter(({ id }) => id !== device?.id)
      .map(({ id, name }) => ({ label: `Use ${name}`, hint: 'Device', run: () => selectDevice(id) })),
    ...VIEWS.map((view) => ({
      label: view === 'sdks' ? 'SDKs' : `${view[0]?.toUpperCase()}${view.slice(1)}`,
      hint: 'Go to',
      run: () => go(view),
    })),
    ...(apps.data.value?.apps ?? []).flatMap(({ package: app }) => [
      { label: `Launch ${app}`, hint: 'App', run: () => void launchApp(app) },
      { label: `Logs of ${app}`, hint: 'App', run: () => go('logs', app) },
    ]),
    ...THEMES.filter((name) => name !== theme.value).map((name) => ({
      label: name === 'system' ? 'Use the theme of the system' : `Use the ${name} theme`,
      hint: 'Appearance',
      run: () => {
        theme.value = name;
      },
    })),
  ];
});

const matches = computed(() => {
  const words = text.value.toLowerCase().split(/\s+/).filter(Boolean);
  return entries.value
    .filter(({ label, hint }) => words.every((word) => `${label} ${hint}`.toLowerCase().includes(word)))
    .slice(0, 60);
});

watch(text, () => {
  active.value = 0;
});

onMounted(() => {
  dialog.value?.showModal();
  input.value?.focus();
});

async function move(offset: number): Promise<void> {
  const { length } = matches.value;
  if (length === 0) return;
  active.value = (active.value + offset + length) % length;
  await nextTick();
  dialog.value?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
}

function run(entry: Entry | undefined): void {
  if (!entry) return;
  emit('close');
  entry.run();
}
</script>

<template>
  <dialog ref="dialog" aria-label="Search or run" @cancel.prevent="emit('close')" @click.self="emit('close')">
    <input
      ref="input"
      v-model="text"
      type="text"
      placeholder="Type what you want to do"
      role="combobox"
      aria-controls="palette"
      aria-expanded="true"
      :aria-activedescendant="`palette-${active}`"
      @keydown.down.prevent="move(1)"
      @keydown.up.prevent="move(-1)"
      @keydown.enter.prevent="run(matches[active])"
    />
    <div id="palette" class="matches" role="listbox">
      <div
        v-for="(entry, index) of matches"
        :id="`palette-${index}`"
        :key="entry.label"
        role="option"
        :aria-selected="index === active"
        @pointermove="active = index"
        @click="run(entry)"
      >
        <span class="spread ellipsis">{{ entry.label }}</span><span class="muted">{{ entry.hint }}</span>
      </div>
      <p v-if="matches.length === 0" class="muted none">Nothing matches.</p>
    </div>
  </dialog>
</template>

<style scoped>
dialog {
  width: 560px;
  max-width: calc(100vw - 48px);
  margin-top: 12vh;
  padding: 0;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface);
  color: var(--text);
  box-shadow: var(--shadow);
}

dialog::backdrop {
  background: rgb(10 20 15 / 20%);
}

dialog input[type="text"] {
  width: 100%;
  min-height: 46px;
  padding: 0 16px;
  border: 0;
  border-bottom: 1px solid var(--border);
  border-radius: 0;
  outline: 0;
  background: none;
  font-size: 15px;
}

.matches {
  max-height: 380px;
  padding: 6px;
  overflow-y: auto;
}

[role="option"] {
  display: flex;
  gap: 12px;
  padding: 6px 10px;
  border-radius: var(--radius);
}

[aria-selected="true"] {
  background: var(--selected);
}

.none {
  padding: 12px;
}
</style>
