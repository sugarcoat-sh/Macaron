<script setup lang="ts">
import { FolderPlus, Hammer, LoaderCircle } from '@lucide/vue';
import EmptyState from '../components/EmptyState.vue';
import PageLayout from '../components/PageLayout.vue';
import ProjectPanel from '../components/ProjectPanel.vue';
import { baseName } from '../format.ts';
import { pickDirectory } from '../native.ts';
import { addProject, forgetProject, projectState, projects, selectedProject } from '../state/projects.ts';

async function add(): Promise<void> {
  const path = await pickDirectory('Choose an Android project');
  if (path) addProject(path);
}
</script>

<template>
  <PageLayout title="Builds">
    <template #actions>
      <button type="button" @click="add"><FolderPlus :size="15" />Add project…</button>
    </template>
    <EmptyState
      v-if="!selectedProject"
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
          :aria-selected="path === selectedProject"
          @click="selectedProject = path"
        >
          {{ baseName(path) }}<LoaderCircle v-if="projectState(path).task !== undefined" :size="13" class="spin" />
        </button>
      </div>
      <ProjectPanel :key="selectedProject" :path="selectedProject" @forget="forgetProject(selectedProject)" />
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
