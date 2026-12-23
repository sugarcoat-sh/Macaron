<script setup lang="ts">
import { FolderPlus, Hammer } from '@lucide/vue';
import { ref } from 'vue';
import EmptyState from '../components/EmptyState.vue';
import PageLayout from '../components/PageLayout.vue';
import ProjectPanel from '../components/ProjectPanel.vue';
import { baseName } from '../format.ts';
import { pickDirectory } from '../native.ts';
import { isStringList, stored } from '../state/storage.ts';

const projects = stored<string[]>('projects', [], isStringList);
const selected = ref(projects.value[0]);

async function add(): Promise<void> {
  const path = await pickDirectory('Choose an Android project');
  if (!path) return;
  if (!projects.value.includes(path)) projects.value = [path, ...projects.value];
  selected.value = path;
}

function forget(path: string): void {
  projects.value = projects.value.filter((entry) => entry !== path);
  selected.value = projects.value[0];
}
</script>

<template>
  <PageLayout title="Builds">
    <template #actions>
      <button type="button" @click="add"><FolderPlus :size="15" />Add project…</button>
    </template>
    <EmptyState
      v-if="!selected"
      :icon="Hammer"
      title="No projects yet"
      text="Native Android projects work, and so do Capacitor, Cordova, React Native and Flutter ones."
    >
      <button type="button" class="primary" @click="add">Add a project</button>
    </EmptyState>
    <template v-else>
      <div v-if="projects.length > 1" class="tabs" role="tablist" aria-label="Projects">
        <button
          v-for="path of projects"
          :key="path"
          type="button"
          class="plain"
          role="tab"
          :title="path"
          :aria-selected="path === selected"
          @click="selected = path"
        >
          {{ baseName(path) }}
        </button>
      </div>
      <ProjectPanel :key="selected" :path="selected" @forget="forget(selected)" />
    </template>
  </PageLayout>
</template>

<style scoped>
.tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: 16px;
}

[aria-selected="true"] {
  background: var(--selected);
  font-weight: 600;
}
</style>
