<script setup lang="ts">
import { ArrowDownToLine, Eraser, Pause, Play, X } from '@lucide/vue';
import { onScopeDispose, reactive, ref, shallowRef, watch } from 'vue';
import { formatTime } from '../format.ts';
import { createFilter, LEVELS, LogBuffer, type LogEntry, type LogLevel, type LogLine } from '../logs.ts';
import { pickTarget } from '../native.ts';
import { showFile } from '../state/actions.ts';
import { call, stream } from '../state/backend.ts';
import { viewTarget } from '../state/navigation.ts';
import { useQuery } from '../state/query.ts';
import { stored } from '../state/storage.ts';
import { perform } from '../state/tasks.ts';
import ErrorState from './ErrorState.vue';
import VirtualList from './VirtualList.vue';

const props = defineProps<{ device: string }>();
const { device } = props;

const buffer = new LogBuffer(50_000);
const lines = shallowRef<readonly LogLine[]>([]);
const app = ref(viewTarget.value ?? '');
const filter = reactive({
  level: stored<LogLevel>('logs.level', 'debug', (value): value is LogLevel =>
    LEVELS.includes(value as LogLevel),
  ),
  text: '',
});
const paused = ref(false);
/** Entries that arrived while it was paused. */
let waiting: LogEntry[] = [];
const waitingCount = ref(0);
const follow = ref(true);
const selected = shallowRef<LogLine>();
const error = shallowRef<unknown>();
const apps = useQuery((signal) => call('app.list', {}, { device, signal }));

let controller: AbortController | undefined;
onScopeDispose(() => controller?.abort());

async function start(): Promise<void> {
  controller?.abort();
  const current = new AbortController();
  controller = current;
  error.value = undefined;
  clear();
  const add = (events: { entry: LogEntry }[]) => {
    if (current.signal.aborted) return;
    const entries = events.map(({ entry }) => entry);
    if (!paused.value) return show(entries);
    waiting = [...waiting, ...entries].slice(-buffer.limit);
    waitingCount.value = waiting.length;
  };
  try {
    await stream('logs', { app: app.value || undefined, lines: 2000, follow: true }, add, {
      device,
      signal: current.signal,
    });
  } catch (reason) {
    if (!current.signal.aborted) error.value = reason;
  }
}

function show(entries: readonly LogEntry[]): void {
  buffer.add(entries);
  lines.value = buffer.matching;
}

function clear(): void {
  buffer.clear();
  waiting = [];
  waitingCount.value = 0;
  lines.value = [];
  selected.value = undefined;
}

function togglePause(): void {
  paused.value = !paused.value;
  if (paused.value) return;
  show(waiting);
  waiting = [];
  waitingCount.value = 0;
}

watch(app, start, { immediate: true });
watch(
  filter,
  () => {
    buffer.setFilter(filter);
    lines.value = buffer.matching;
  },
  { immediate: true },
);

/** Saves what the device still has, which goes back further than what is shown here. */
async function save(): Promise<void> {
  const output = await pickTarget('Save logs', `${app.value || 'device'}.log`, [
    { name: 'Log', extensions: ['log', 'txt'] },
  ]);
  if (!output) return;
  await perform(
    'logs',
    { app: app.value || undefined, level: filter.level, output, lines: 100_000 },
    {
      device,
      title: 'Saving logs',
      done: { text: 'Saved the logs', action: { label: 'Show', run: () => void showFile(output) } },
    },
  );
}

const firstLine = (message: string) => message.split('\n', 1)[0];
/** Crashes are what one usually looks for. */
const isCrash = createFilter({ level: 'error', text: 'tag:androidruntime' });
</script>

<template>
  <div class="logs">
    <div class="row toolbar">
      <input v-model="filter.text" type="search" class="spread" placeholder="Search, tag:Name, -without" aria-label="Search logs" />
      <select v-model="app" aria-label="App">
        <option value="">All apps</option>
        <option v-if="app && !apps.data.value?.apps.some(({ package: name }) => name === app)" :value="app">{{ app }}</option>
        <option v-for="{ package: name } of apps.data.value?.apps" :key="name" :value="name">{{ name }}</option>
      </select>
      <select v-model="filter.level" aria-label="Lowest level">
        <option v-for="level of LEVELS" :key="level" :value="level">{{ level[0]?.toUpperCase() }}{{ level.slice(1) }}</option>
      </select>
      <button type="button" @click="togglePause">
        <component :is="paused ? Play : Pause" :size="14" />{{ paused ? `Continue (${waitingCount})` : 'Pause' }}
      </button>
      <button type="button" class="plain icon" title="Clear the view" aria-label="Clear the view" @click="clear"><Eraser :size="15" /></button>
      <button type="button" class="plain icon" title="Save to a file" aria-label="Save to a file" @click="save">
        <ArrowDownToLine :size="15" />
      </button>
    </div>
    <ErrorState v-if="error" :error="error" @retry="start" />
    <div class="lines">
      <VirtualList v-slot="{ item: line }" v-model:follow="follow" :items="lines" :row-height="20" :item-key="(line) => line.number">
        <div
          class="line mono"
          :class="[line.level, { selected: line === selected, crash: isCrash(line) }]"
          @click="selected = line === selected ? undefined : line"
        >
          <span class="muted">{{ formatTime(line.timestamp) }}</span>
          <span class="level">{{ line.level[0]?.toUpperCase() }}</span>
          <span class="tag ellipsis">{{ line.tag }}</span>
          <span class="message">{{ firstLine(line.message) }}</span>
        </div>
      </VirtualList>
      <p v-if="lines.length === 0 && !error" class="muted none">
        {{ app ? `Nothing from ${app} yet. Logs appear here once it runs.` : 'Nothing yet.' }}
      </p>
      <button v-if="!follow && lines.length > 0" type="button" class="latest" @click="follow = true">
        <ArrowDownToLine :size="14" />Latest
      </button>
    </div>
    <div v-if="selected" class="details">
      <div class="row">
        <b class="spread selectable ellipsis">{{ selected.tag }}</b>
        <span class="muted">{{ selected.level }}, process {{ selected.pid }}, thread {{ selected.tid }}</span>
        <button type="button" class="plain icon" aria-label="Close" @click="selected = undefined"><X :size="14" /></button>
      </div>
      <pre>{{ selected.message }}</pre>
    </div>
  </div>
</template>

<style scoped>
.logs {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  margin: 0 -20px;
}

.toolbar {
  padding: 2px 20px 10px;
}

.toolbar select {
  max-width: 200px;
}

.error {
  margin: 0 20px 10px;
}

.lines {
  position: relative;
  display: flex;
  flex: 1;
  min-height: 0;
  border-top: 1px solid var(--border);
}

.line {
  display: grid;
  grid-template-columns: 88px 14px 170px minmax(0, 1fr);
  gap: 8px;
  height: 20px;
  padding: 0 20px;
  line-height: 20px;
  white-space: pre;
}

.line:hover {
  background: var(--hover);
}

.line.selected {
  background: var(--selected);
}

.tag {
  color: var(--muted);
}

.message {
  overflow: hidden;
  text-overflow: ellipsis;
}

.level {
  font-weight: 700;
}

.verbose .level,
.verbose .message {
  color: var(--muted);
}

.info .level {
  color: var(--green);
}

.debug .level {
  color: var(--blue);
}

.warning .level,
.warning .message {
  color: var(--amber);
}

.error .level,
.error .message,
.fatal .level,
.fatal .message {
  color: var(--red);
}

.crash {
  background: var(--red-soft);
}

.none {
  position: absolute;
  inset: 40% 0 auto;
  text-align: center;
}

.latest {
  position: absolute;
  right: 28px;
  bottom: 14px;
  box-shadow: var(--shadow);
}

.details {
  max-height: 45%;
  padding: 6px 12px 12px 20px;
  overflow-y: auto;
  border-top: 1px solid var(--border);
}

pre {
  margin: 4px 0 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
