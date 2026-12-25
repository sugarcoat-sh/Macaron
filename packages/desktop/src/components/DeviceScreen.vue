<script setup lang="ts">
import { ArrowLeft, Circle, Moon, Power, Square } from '@lucide/vue';
import type { RpcCallError } from '@sugarcoat.sh/macaron/rpc';
import { computed, onScopeDispose, ref, shallowRef, useTemplateRef } from 'vue';
import { call, stream } from '../state/backend.ts';
import { notifyError } from '../state/notices.ts';
import { Finger } from '../state/touch.ts';
import { canPlay, VideoPlayer } from '../video.ts';
import AppSpinner from './AppSpinner.vue';
import ErrorState from './ErrorState.vue';

/**
 * Shows the screen as video from the recorder of Android, and passes on touches and text. Where that does not work, it is a
 * sequence of screenshots, which most phones need a second or more for each.
 */
const props = defineProps<{ device: string }>();

/** Leaves the device some time for other things. */
const PAUSE_MS = 150;
/** Shorter movements are taps by an unsteady hand. */
const TAP_DISTANCE = 12;

/** What the device calls its size, which taps refer to. The picture is smaller. */
const size = shallowRef<{ width: number; height: number }>();
const on = ref(true);
/** Something has been drawn. */
const drawn = ref(false);
const screenshot = shallowRef<string>();
const error = shallowRef<unknown>();
const text = ref('');
const canvas = useTemplateRef('canvas');
const { device } = props;
const ratio = computed(() => (size.value ? size.value.width / size.value.height : 9 / 20));

let live = canPlay();
let controller: AbortController | undefined;
let disposed = false;

const player = new VideoPlayer(
  (frame) => {
    const target = canvas.value;
    if (!target) return;
    const { displayWidth, displayHeight } = frame;
    if (target.width !== displayWidth || target.height !== displayHeight) {
      target.width = displayWidth;
      target.height = displayHeight;
    }
    target.getContext('2d')?.drawImage(frame, 0, 0);
    drawn.value = true;
  },
  () => {
    live = false;
    void watchScreen();
  },
);

async function follow(signal: AbortSignal): Promise<void> {
  await stream(
    'screen.stream',
    {},
    (events) => {
      if (signal.aborted) return;
      for (const { screen, picture } of events) {
        if (screen) {
          const { width, height } = screen;
          on.value = screen.on;
          size.value = { width, height };
          drawn.value = false;
          player.restart();
        }
        if (picture) player.push(picture);
      }
    },
    { device, signal },
  );
}

async function takeScreenshots(signal: AbortSignal): Promise<void> {
  on.value = true;
  while (!signal.aborted) {
    const { data, width, height } = await call('screen.image', {}, { device, signal });
    size.value = { width, height };
    screenshot.value = `data:image/png;base64,${data}`;
    await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
  }
}

async function watchScreen(): Promise<void> {
  controller?.abort();
  player.restart();
  error.value = undefined;
  if (disposed || document.hidden) return;
  const current = new AbortController();
  controller = current;
  const { signal } = current;
  try {
    await (live ? follow(signal) : takeScreenshots(signal));
  } catch (reason) {
    if (signal.aborted) return;
    if (live && (reason as RpcCallError).code === 'SCREEN_CAPTURE_FAILED') {
      live = false;
      return watchScreen();
    }
    error.value = reason;
  }
}
void watchScreen();
// Nobody sees it in a window that is hidden.
document.addEventListener('visibilitychange', watchScreen);
onScopeDispose(() => {
  disposed = true;
  document.removeEventListener('visibilitychange', watchScreen);
  controller?.abort();
  finger.close();
  player.close();
});

async function send(action: Promise<unknown>): Promise<void> {
  try {
    await action;
  } catch (reason) {
    notifyError(reason);
  }
}

function position(event: PointerEvent): { x: number; y: number } {
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
  const { width = 0, height = 0 } = size.value ?? {};
  const scale = (value: number, length: number, pixels: number) =>
    Math.min(pixels - 1, Math.max(0, Math.round((value / length) * pixels)));
  return {
    x: scale(event.clientX - box.left, box.width, width),
    y: scale(event.clientY - box.top, box.height, height),
  };
}

const finger = new Finger(device, notifyError);
// Says why once it is needed.
finger.ready().catch(() => {});

type Point = { x: number; y: number };
let start: (Point & { time: number }) | undefined;
let last: Point = { x: 0, y: 0 };

function onDown(event: PointerEvent): void {
  if (event.button !== 0 || !size.value) return;
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  last = position(event);
  start = { ...last, time: event.timeStamp };
  finger.send({ action: 'down', ...last });
}

function onMove(event: PointerEvent): void {
  if (!start) return;
  const { x, y } = position(event);
  if (x === last.x && y === last.y) return;
  last = { x, y };
  finger.send({ action: 'move', x, y });
}

function onUp(event: PointerEvent): void {
  if (!start) return;
  onMove(event);
  const gesture = { start, end: last, duration: Math.round(event.timeStamp - start.time) };
  start = undefined;
  finger.send({ action: 'up', ...last });
  finger.ready().then(
    (able) => able || sendAtOnce(gesture),
    () => {},
  );
}

function onCancel(): void {
  if (!start) return;
  start = undefined;
  finger.send({ action: 'cancel', ...last });
}

/** For devices that only know complete gestures. */
function sendAtOnce({ start, end, duration }: { start: Point; end: Point; duration: number }): void {
  const { x, y } = start;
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
    <div v-else class="frame" :style="{ '--ratio': ratio }">
      <div v-if="!on" class="screen off">
        <Moon :size="22" />
        <p>The screen is off.</p>
        <button type="button" @click="press('wakeup')">Wake it up</button>
      </div>
      <div
        v-else
        class="screen"
        :class="{ empty: !drawn && !screenshot }"
        role="img"
        aria-label="Screen of the device"
        @pointerdown="onDown"
        @pointermove="onMove"
        @pointerup="onUp"
        @pointercancel="onCancel"
      >
        <img v-if="screenshot" :src="screenshot" alt="" draggable="false" />
        <canvas v-else v-show="drawn" ref="canvas" />
        <AppSpinner v-if="!drawn && !screenshot" label="Looking at its screen…" />
      </div>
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
      <button type="button" class="plain icon" title="Turn the screen off or on" aria-label="Turn the screen off or on" @click="press('power')">
        <Power :size="15" />
      </button>
    </div>
  </div>
</template>

<style scoped>
.device {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  min-width: 0;
  min-height: 0;
  padding-bottom: 14px;
}

.frame {
  display: grid;
  flex: 1;
  place-items: center;
  width: 100%;
  min-height: 0;

  /* Its size never depends on what is in it. The screen takes as much of it as its shape allows. */
  container-type: size;
}

.screen {
  position: relative;
  display: grid;
  place-items: center;
  width: min(100cqw, 100cqh * var(--ratio));
  aspect-ratio: var(--ratio);
  overflow: hidden;
  border: 1px solid var(--border-strong);
  border-radius: 14px;
  cursor: pointer;
  touch-action: none;
}

.screen.empty,
.screen.off {
  border-style: dashed;
  color: var(--muted);
  cursor: default;
}

.off {
  gap: 10px;
  align-content: center;
}

img,
canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}

.controls {
  flex: none;
  max-width: 100%;
}

form,
input {
  min-width: 0;
}

input {
  width: 100%;
}
</style>
