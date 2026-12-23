<script setup lang="ts">
defineProps<{
  title: string;
  subtitle?: string /** The content takes care of scrolling itself. */;
  fill?: boolean;
}>();
defineSlots<{ default(): unknown; actions?(): unknown }>();
</script>

<template>
  <section class="page">
    <header>
      <h1>{{ title }}</h1>
      <span v-if="subtitle" class="muted ellipsis">{{ subtitle }}</span>
      <div class="spread" />
      <slot name="actions" />
    </header>
    <div class="content" :class="{ fill }"><slot /></div>
  </section>
</template>

<style scoped>
.page {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
}

header {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 52px;
  padding: 8px 20px;
}

h1 {
  font-size: 16px;
  font-weight: 650;
  white-space: nowrap;
}

.content {
  flex: 1;
  min-height: 0;
  padding: 4px 20px 24px;
  overflow-y: auto;
}

.content.fill {
  display: flex;
  flex-direction: column;
  padding-bottom: 0;
  overflow: hidden;
}
</style>
