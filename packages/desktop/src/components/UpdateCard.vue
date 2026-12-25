<script setup lang="ts">
import { ArrowUpCircle, X } from '@lucide/vue';
import { dismissUpdate, openRelease, reminder, updates } from '../state/updates.ts';
import UpdateButton from './UpdateButton.vue';
</script>

<template>
  <section v-if="reminder" class="card stack" aria-label="Update">
    <div class="row">
      <ArrowUpCircle :size="15" />
      <p class="spread">Macaron {{ updates.version }} is available</p>
      <button v-if="updates.state === 'idle'" type="button" class="plain icon" aria-label="Not now" @click="dismissUpdate"><X :size="14" /></button>
    </div>
    <div class="row">
      <UpdateButton />
      <button v-if="updates.state === 'idle' && updates.installable" type="button" class="plain" @click="openRelease()">What’s new</button>
    </div>
  </section>
</template>

<style scoped>
.card {
  gap: 6px;
  margin: 0 10px 10px;
  padding: 8px 6px 9px 10px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--raised);
  font-size: 12px;
}

.row {
  flex-wrap: nowrap;
  gap: 7px;
}

.row:last-child {
  flex-wrap: wrap;
}

svg {
  flex: none;
  color: var(--accent);
}

.icon svg {
  color: inherit;
}
</style>
