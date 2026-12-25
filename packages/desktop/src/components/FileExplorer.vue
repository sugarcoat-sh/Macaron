<script setup lang="ts">
import { ArrowUp, File, FileSymlink, Folder, FolderPlus, RefreshCw, Upload } from '@lucide/vue';
import type { MethodResult } from '@sugarcoat.sh/macaron/rpc';
import { computed, ref } from 'vue';
import { baseName, formatBytes, formatDate } from '../format.ts';
import { pickDirectory, pickFiles } from '../native.ts';
import { showFile } from '../state/actions.ts';
import { call } from '../state/backend.ts';
import { askText } from '../state/dialogs.ts';
import { useDrop } from '../state/drop.ts';
import { useQuery } from '../state/query.ts';
import { perform } from '../state/tasks.ts';
import ActionMenu, { type MenuItem } from './ActionMenu.vue';
import QueryState from './QueryState.vue';
import VirtualList from './VirtualList.vue';

type Entry = MethodResult<'file.list'>['entries'][number];

const HOME = '/sdcard';
const props = defineProps<{ device: string }>();
const { device } = props;

const path = ref(HOME);
const address = ref(HOME);
const search = ref('');
const { data, error, loading, reload } = useQuery(
  (signal) => call('file.list', { path: path.value }, { device, signal }),
  path,
);

const ICONS = { directory: Folder, symlink: FileSymlink, file: File, other: File };
const isDirectory = ({ type }: Entry) => type === 'directory' || type === 'symlink';

const entries = computed(() => {
  const text = search.value.toLowerCase();
  return (data.value?.entries ?? [])
    .filter(({ name }) => name.toLowerCase().includes(text))
    .toSorted(
      (a, b) =>
        Number(isDirectory(b)) - Number(isDirectory(a)) ||
        a.name.localeCompare(b.name, undefined, { numeric: true }),
    );
});

function open(target: string): void {
  search.value = '';
  address.value = target;
  if (path.value === target) void reload();
  else path.value = target;
}

const parent = computed(() => path.value.replace(/\/[^/]*\/?$/, '') || '/');
const inside = (name: string) => `${path.value.replace(/\/$/, '')}/${name}`;

async function upload(files: string[]): Promise<void> {
  for (const source of files) {
    const name = baseName(source);
    const result = await perform(
      'file.push',
      { source, target: `${path.value.replace(/\/$/, '')}/` },
      { device, title: `Copying ${name} to the device`, done: `Copied ${name}` },
    );
    if (!result) break;
  }
  await reload();
}

async function download({ name, path: source }: Entry): Promise<void> {
  const directory = await pickDirectory(`Where to save ${name}`);
  if (!directory) return;
  await perform(
    'file.pull',
    { source, target: directory },
    {
      device,
      title: `Copying ${name}`,
      done: ({ transfer }) => ({
        text: `Saved ${name}`,
        action: { label: 'Show', run: () => void showFile(transfer.target) },
      }),
    },
  );
}

async function rename({ name, path: source }: Entry): Promise<void> {
  const target = await askText(`New name for ${name}`, name);
  if (!target) return;
  await perform(
    'file.move',
    { source, target: target.startsWith('/') ? target : inside(target) },
    { device, title: `Renaming ${name}` },
  );
  await reload();
}

async function remove({ name, path: target, type }: Entry): Promise<void> {
  await perform(
    'file.delete',
    { path: target, recursive: type === 'directory' },
    { device, title: `Deleting ${name}`, confirm: 'Delete', done: `Deleted ${name}` },
  );
  await reload();
}

async function createDirectory(): Promise<void> {
  const name = await askText('Name of the new folder');
  if (!name) return;
  await perform('file.mkdir', { path: inside(name) }, { device, title: `Creating ${name}` });
  await reload();
}

const chooseUpload = async () => {
  const files = await pickFiles('Choose files to copy to the device');
  if (files.length > 0) await upload(files);
};

const actions = (entry: Entry): MenuItem[] => [
  { label: 'Save to this computer…', run: () => void download(entry) },
  { label: 'Rename or move…', run: () => void rename(entry) },
  { label: 'Delete…', danger: true, run: () => void remove(entry) },
];

useDrop(() => ({ label: `Drop to copy to ${path.value}`, drop: (files) => void upload(files) }));
</script>

<template>
  <div class="files">
    <form class="row" @submit.prevent="open(address)">
      <button type="button" class="icon" :disabled="path === '/'" title="Up" aria-label="Up" @click="open(parent)"><ArrowUp :size="15" /></button>
      <input v-model="address" class="spread mono" aria-label="Path" spellcheck="false" autocapitalize="off" />
      <input v-model="search" type="search" placeholder="Search" aria-label="Search this folder" />
      <button type="button" class="icon" title="Reload" aria-label="Reload" @click="reload">
        <RefreshCw :size="14" :class="{ spin: loading }" />
      </button>
      <button type="button" class="icon" title="New folder" aria-label="New folder" @click="createDirectory"><FolderPlus :size="15" /></button>
      <button type="button" @click="chooseUpload"><Upload :size="14" />Copy to device…</button>
    </form>
    <QueryState :data="data" :error="error" @retry="open(address)">
      <p v-if="entries.length === 0" class="muted none">{{ search ? 'Nothing matches.' : 'This folder is empty.' }}</p>
      <VirtualList v-else v-slot="{ item: entry }" :items="entries" :row-height="34" :item-key="(entry) => entry.path">
        <div class="entry" @dblclick="isDirectory(entry) && open(entry.path)">
          <component :is="ICONS[entry.type]" :size="16" :stroke-width="1.7" class="muted" />
          <button v-if="isDirectory(entry)" type="button" class="plain name ellipsis" @click="open(entry.path)">{{ entry.name }}</button>
          <span v-else class="name ellipsis selectable">{{ entry.name }}</span>
          <span class="muted size">{{ entry.type === 'file' ? formatBytes(entry.size) : '' }}</span>
          <span class="muted">{{ formatDate(entry.modifiedAt) }}</span>
          <ActionMenu :items="actions(entry)" :label="`Actions for ${entry.name}`" />
        </div>
      </VirtualList>
    </QueryState>
  </div>
</template>

<style scoped>
.files {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  padding: 2px 0 0;
}

.entry {
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr) 80px 160px 30px;
  gap: 8px;
  align-items: center;
  height: 34px;

  /* The scroll bar covers what is at the end, and takes its clicks. */
  padding: 0 18px 0 8px;
  border-radius: var(--radius);
}

.entry:hover {
  background: var(--hover);
}

.name {
  justify-self: start;
  max-width: 100%;
  padding: 3px 6px;
}

.size {
  text-align: right;
}

.none {
  padding: 40px;
  text-align: center;
}
</style>
