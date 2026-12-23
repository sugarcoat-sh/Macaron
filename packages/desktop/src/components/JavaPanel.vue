<script setup lang="ts">
import { computed } from 'vue';
import { call } from '../state/backend.ts';
import { useQuery } from '../state/query.ts';
import { perform } from '../state/tasks.ts';
import EmptyState from './EmptyState.vue';
import QueryState from './QueryState.vue';

const VERSION = 21;
const { data, error, reload } = useQuery(
  async (signal) => (await call('java.list', {}, { signal })).installations,
);
const hasOwn = computed(() => data.value?.some(({ major }) => major === VERSION));

async function change(action: Promise<unknown>): Promise<void> {
  if (await action) await reload();
}

const install = () =>
  change(
    perform(
      'java.install',
      { version: VERSION, use: true },
      { title: `Installing Java ${VERSION}`, done: `Installed Java ${VERSION}` },
    ),
  );
const use = (home: string) => change(perform('java.use', { home }, { title: 'Choosing Java' }));
</script>

<template>
  <QueryState v-slot="{ data: installations }" :data="data" :error="error" @retry="reload">
    <EmptyState v-if="installations.length === 0" title="There is no Java on this computer" text="Building apps and managing the SDK takes one." />
    <ul v-else class="panel list">
      <li v-for="java of installations" :key="java.home">
        <div class="spread">
          <p>{{ java.vendor ?? 'Java' }} {{ java.version }}</p>
          <p class="muted mono ellipsis selectable" :title="java.home">{{ java.home }}</p>
        </div>
        <span v-if="java.selected" class="badge">In use</span>
        <button v-else type="button" @click="use(java.home)">Use</button>
      </li>
    </ul>
    <p v-if="!hasOwn" class="install">
      <button type="button" :class="{ primary: installations.length === 0 }" @click="install">Install Java {{ VERSION }}</button>
      <span class="muted">Eclipse Temurin, only for Macaron</span>
    </p>
  </QueryState>
</template>

<style scoped>
.list {
  max-width: 860px;
}

.install {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 14px;
}
</style>
