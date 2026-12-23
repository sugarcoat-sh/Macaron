<script setup lang="ts">
import { ArrowLeft, Circle, Square } from '@lucide/vue';
import { onScopeDispose, ref, shallowRef, useTemplateRef } from 'vue';
import { call } from '../state/backend.ts';
import { notifyError } from '../state/notices.ts';
import AppSpinner from './AppSpinner.vue';
import ErrorState from './ErrorState.vue';

/**
 * Shows the screen as a sequence of screenshots, and passes on taps, swipes and text. That is a few images per second: enough to
 * see and try something, and it needs nothing on the device.
 */
const props = defineProps<{ device: string }>();

/** Leaves the device some time for other things. */
const PAUSE_MS = 150;
/** Shorter movements are taps by an unsteady hand. */
const TAP_DISTANCE = 12;

const image = shallowRef<{ data: string; width: number; height: number }>();
const error = shallowRef<unknown>();
const text = ref('');
const screen = useTemplateRef('screen');
const { device } = props;
const controller = new AbortController();
const { signal } = controller;
onScopeDispose(() => controller.abort());

async function watchScreen(): Promise<void> {
  error.value = undefined;
  try {
    while (!signal.aborted) {
      if (!document.hidden) image.value = await call('screen.image', {}, { device, signal });
      await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    }
  } catch (reason) {
    if (!signal.aborted) error.value = reason;
  }
}
void watchScreen();

async function send(action: Promise<unknown>): Promise<void> {
  try {
    await action;
  } catch (reason) {
    notifyError(reason);
  }
}

function position(event: PointerEvent): { x: number; y: number } {
  const box = screen.value?.getBoundingClientRect();
  const { width = 0, height = 0 } = image.value ?? {};
  if (!box) return { x: 0, y: 0 };
  const scale = (value: number, size: number, pixels: number) =>
    Math.min(pixels - 1, Math.max(0, Math.round((value / size) * pixels)));
  return {
    x: scale(event.clientX - box.left, box.width, width),
    y: scale(event.clientY - box.top, box.height, height),
  };
}

let start: { x: number; y: number; time: number } | undefined;

function onDown(event: PointerEvent): void {
  if (event.button !== 0) return;
  screen.value?.setPointerCapture(event.pointerId);
  start = { ...position(event), time: event.timeStamp };
}

function onUp(event: PointerEvent): void {
  if (!start) return;
  const end = position(event);
  const { x, y, time } = start;
  start = undefined;
  const duration = Math.round(event.timeStamp - time);
  const still = Math.hypot(end.x - x, end.y - y) < TAP_DISTANCE;
  if (still && duration < 500) return void send(call('input.tap', { x, y }, { device }));
  // Swiping without moving is a long press.
  const target = still ? { toX: x, toY: y } : { toX: end.x, toY: end.y };
  const input = { fromX: x, fromY: y, ...target, duration: Math.max(50, Math.min(duration, 5000)) };
  void send(call('input.swipe', input, { device }));
}

const press = (key: string) => send(call('input.key', { key }, { device }));

async function type(): Promise<void> {
  if (text.value === '') return void press('enter');
  await send(call('input.text', { text: text.value }, { device }));
  text.value = '';
}
</script>

<template>
  <div class="device">
    <ErrorState v-if="error" :error="error" @retry="watchScreen" />
    <div v-else class="frame">
      <img
        v-if="image"
        ref="screen"
        :src="`data:image/png;base64,${image.data}`"
        alt="Screen of the device"
        draggable="false"
        @pointerdown="onDown"
        @pointerup="onUp"
        @pointercancel="start = undefined"
      />
      <AppSpinner v-else label="Looking at its screen…" />
    </div>
    <div class="row controls">
      <button type="button" class="plain icon" title="Back" aria-label="Back" @click="press('back')"><ArrowLeft :size="16" /></button>
      <button type="button" class="plain icon" title="Home" aria-label="Home" @click="press('home')"><Circle :size="14" /></button>
      <button type="button" class="plain icon" title="Recent apps" aria-label="Recent apps" @click="press('recents')">
        <Square :size="13" />
      </button>
      <form @submit.prevent="type">
        <input v-model="text" placeholder="Type on the device" aria-label="Type on the device" autocomplete="off" spellcheck="false" />
      </form>
    </div>
  </div>
</template>

<style scoped>
.device {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  min-height: 0;
  padding-bottom: 14px;
}

.frame {
  display: grid;
  flex: 1;
  place-items: center;
  min-height: 0;
  max-width: 100%;
}

img {
  display: block;
  max-width: 100%;
  max-height: 100%;
  border: 1px solid var(--border-strong);
  border-radius: 14px;
  cursor: pointer;
  touch-action: none;
}

.controls {
  flex: none;
}
</style>
