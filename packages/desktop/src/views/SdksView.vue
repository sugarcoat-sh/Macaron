<script setup lang="ts">
import { Package, RefreshCw, Trash2 } from '@lucide/vue';
import type { RpcCallError } from '@sugarcoat.sh/macaron/rpc';
import { computed, ref } from 'vue';
import EmptyState from '../components/EmptyState.vue';
import JavaPanel from '../components/JavaPanel.vue';
import PageLayout from '../components/PageLayout.vue';
import QueryState from '../components/QueryState.vue';
import VirtualList from '../components/VirtualList.vue';
import { setUp } from '../state/actions.ts';
import { call } from '../state/backend.ts';
import { viewTarget } from '../state/navigation.ts';
import { useQuery } from '../state/query.ts';
import { perform } from '../state/tasks.ts';

type Tab = 'installed' | 'available' | 'java';
const TABS: { name: Tab; label: string }[] = [
  { name: 'installed', label: 'Installed' },
  { name: 'available', label: 'Available' },
  { name: 'java', label: 'Java' },
];

const tab = ref<Tab>(viewTarget.value ? 'available' : 'installed');
const search = ref(viewTarget.value ?? '');
const previews = ref(false);

const installed = useQuery((signal) => call('sdk.list', {}, { signal }));
/** Takes some seconds, as Google's tool downloads the list. */
const available = useQuery(
  async (signal) =>
    tab.value === 'available' ? call('sdk.search', { all: previews.value }, { signal }) : undefined,
  () => [tab.value === 'available', previews.value].join(),
);

interface Row {
  path: string;
  version: string | null;
  description: string | null;
  installed: boolean;
}

const rows = computed<Row[] | undefined>(() => {
  const list =
    tab.value === 'installed'
      ? installed.data.value?.packages.map((entry) => ({ ...entry, installed: true }))
      : available.data.value?.packages.map((entry) => ({ ...entry, installed: entry.installed !== null }));
  const words = search.value.toLowerCase().split(/\s+/);
  return list?.filter(({ path, description }) => {
    const text = `${path} ${description}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
});
const query = computed(() => (tab.value === 'installed' ? installed : available));
const missing = computed(
  () => (query.value.error.value as RpcCallError | undefined)?.code === 'SDK_NOT_FOUND',
);

async function change(action: Promise<unknown>): Promise<void> {
  if (await action) await Promise.all([installed.reload(), available.reload()]);
}

const install = (path: string) =>
  change(
    perform('sdk.install', { packages: [path] }, { title: `Installing ${path}`, done: `Installed ${path}` }),
  );
const uninstall = (path: string) =>
  change(
    perform(
      'sdk.uninstall',
      { packages: [path] },
      { title: `Removing ${path}`, confirm: 'Remove', done: `Removed ${path}` },
    ),
  );
const update = () =>
  change(
    perform(
      'sdk.update',
      {},
      {
        title: 'Updating SDK packages',
        done: ({ updates }) =>
          updates.length === 0
            ? 'Everything is up to date'
            : {
                text: `Updated ${updates.length} packages`,
                detail: updates.map(({ path, to }) => `${path} ${to}`).join('\n'),
              },
      },
    ),
  );
</script>

<template>
  <PageLayout title="SDKs" :fill="tab !== 'java' && !missing">
    <template #actions>
      <button v-if="tab === 'installed' && !missing" type="button" @click="update"><RefreshCw :size="14" />Update all</button>
    </template>
    <div class="row bar">
      <div class="row tabs" role="tablist">
        <button
          v-for="{ name, label } of TABS"
          :key="name"
          type="button"
          class="plain"
          role="tab"
          :aria-selected="tab === name"
          @click="tab = name"
        >
          {{ label }}
        </button>
      </div>
      <template v-if="tab !== 'java' && !missing">
        <input v-model="search" type="search" class="spread" placeholder="Search, such as system-images android-36" aria-label="Search packages" />
        <label v-if="tab === 'available'" class="check"><input v-model="previews" type="checkbox" />Previews</label>
      </template>
    </div>
    <JavaPanel v-if="tab === 'java'" />
    <EmptyState v-else-if="missing" :icon="Package" title="There is no Android SDK on this computer" text="Macaron can install it, and Java if that is missing too.">
      <button type="button" class="primary" @click="change(setUp())">Set up…</button>
    </EmptyState>
    <QueryState
      v-else
      v-slot="{ data }"
      :data="rows"
      :error="query.error.value"
      :label="tab === 'available' ? 'Asking Google what there is…' : undefined"
      @retry="query.reload"
    >
      <p v-if="data.length === 0" class="muted">Nothing matches.</p>
      <VirtualList v-slot="{ item }" :items="data" :row-height="46" :item-key="(item) => item.path">
        <div class="package">
          <div class="spread">
            <p class="ellipsis" :title="item.description ?? undefined">{{ item.description ?? item.path }}</p>
            <p class="muted mono ellipsis selectable">{{ item.path }}</p>
          </div>
          <span class="muted">{{ item.version }}</span>
          <button
            v-if="tab === 'installed'"
            type="button"
            class="plain icon"
            title="Remove"
            :aria-label="`Remove ${item.path}`"
            @click="uninstall(item.path)"
          >
            <Trash2 :size="15" />
          </button>
          <span v-else-if="item.installed" class="badge">Installed</span>
          <button v-else type="button" @click="install(item.path)">Install</button>
        </div>
      </VirtualList>
    </QueryState>
  </PageLayout>
</template>

<style scoped>
.bar {
  padding: 2px 2px 12px;
}

.tabs {
  gap: 4px;
}

[aria-selected="true"] {
  background: var(--selected);
  font-weight: 600;
}

.package {
  display: flex;
  align-items: center;
  gap: 14px;
  height: 46px;
  padding: 0 8px 0 2px;
  border-bottom: 1px solid var(--border);
}
</style>
