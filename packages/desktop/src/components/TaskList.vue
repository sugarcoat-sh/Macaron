<script setup lang="ts">
import { LoaderCircle, X } from '@lucide/vue';
import { cancelTask, tasks } from '../state/tasks.ts';
</script>

<template>
  <ul v-if="tasks.size > 0" class="tasks" aria-label="Running">
    <li v-for="[id, task] of tasks" :key="id">
      <LoaderCircle :size="14" class="spin" />
      <div class="spread">
        <p class="ellipsis" :title="task.title">{{ task.title }}</p>
        <p class="muted ellipsis" :title="task.progress?.message">
          {{ task.cancelling ? 'Cancelling…' : (task.progress?.message ?? 'Working…') }}
        </p>
        <progress v-if="task.progress?.percent != null" :value="task.progress.percent" max="100" />
      </div>
      <button type="button" class="plain icon" :disabled="task.cancelling" :aria-label="`Cancel: ${task.title}`" @click="cancelTask(id)">
        <X :size="14" />
      </button>
    </li>
  </ul>
</template>

<style scoped>
.tasks {
  max-height: 40%;
  padding: 6px 0;
  overflow-y: auto;
  border-top: 1px solid var(--border);
}

li {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 4px 5px 10px;
  font-size: 12px;
}

svg {
  flex: none;
}

progress {
  display: block;
  width: 100%;
  height: 3px;
  margin-top: 4px;
  overflow: hidden;
  appearance: none;
  border: 0;
  border-radius: 3px;
  background: var(--border);
}

progress::-webkit-progress-bar {
  background: var(--border);
}

progress::-webkit-progress-value {
  background: var(--accent);
}
</style>
