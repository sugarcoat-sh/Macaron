<script setup lang="ts" generic="T">
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue';

/** Renders only the rows that can be seen. All rows have the same height. */
const props = defineProps<{
  items: readonly T[];
  rowHeight: number;
  itemKey: (item: T, index: number) => string | number;
  /** Stays at the end while items are added there, unless scrolled away. */
  follow?: boolean;
}>();
const emit = defineEmits<{ 'update:follow': [boolean] }>();
defineSlots<{ default(props: { item: T; index: number }): unknown }>();

const EXTRA_ROWS = 8;
const root = useTemplateRef('root');
const top = ref(0);
const height = ref(600);

const first = computed(() => Math.max(0, Math.floor(top.value / props.rowHeight) - EXTRA_ROWS));
const last = computed(() =>
  Math.min(props.items.length, Math.ceil((top.value + height.value) / props.rowHeight) + EXTRA_ROWS),
);
const visible = computed(() =>
  props.items.slice(first.value, last.value).map((item, offset) => ({ item, index: first.value + offset })),
);

function onScroll(): void {
  const element = root.value;
  if (!element) return;
  const up = element.scrollTop < top.value;
  top.value = element.scrollTop;
  const atEnd = element.scrollHeight - element.scrollTop - element.clientHeight < props.rowHeight;
  // Growing content moves the end away, which is not the user scrolling.
  if (atEnd !== (props.follow ?? false) && (atEnd || up)) emit('update:follow', atEnd);
}

function scrollToEnd(): void {
  if (props.follow && root.value) root.value.scrollTop = root.value.scrollHeight;
}

watch(() => [props.items, props.items.length, props.follow], scrollToEnd, { flush: 'post' });

const observer = new ResizeObserver(([entry]) => {
  if (!entry) return;
  height.value = entry.contentRect.height;
  scrollToEnd();
});
onMounted(() => {
  if (root.value) observer.observe(root.value);
});
onBeforeUnmount(() => observer.disconnect());

defineExpose({
  /** Scrolls just as far as needed for a row to be seen. */
  reveal(index: number) {
    const element = root.value;
    if (!element) return;
    const start = index * props.rowHeight;
    if (start < element.scrollTop) element.scrollTop = start;
    else if (start + props.rowHeight > element.scrollTop + element.clientHeight)
      element.scrollTop = start + props.rowHeight - element.clientHeight;
  },
});
</script>

<template>
  <div ref="root" class="virtual" tabindex="-1" @scroll.passive="onScroll">
    <div class="all" :style="{ height: `${items.length * rowHeight}px` }">
      <div class="window" :style="{ transform: `translateY(${first * rowHeight}px)` }">
        <div v-for="{ item, index } of visible" :key="itemKey(item, index)" :style="{ height: `${rowHeight}px` }">
          <slot :item="item" :index="index" />
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.virtual {
  flex: 1;
  min-height: 0;
  overflow: auto;
  overflow-anchor: none;
}

.all {
  overflow: hidden;
}
</style>
