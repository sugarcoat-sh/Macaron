<script setup lang="ts">
import type { MethodResult, RpcCallError } from '@sugarcoat.sh/macaron/rpc';
import { nextTick, reactive, ref, shallowRef, useTemplateRef } from 'vue';
import { selectDevice, showDevice } from '../state/devices.ts';
import { notify } from '../state/notices.ts';
import { cancelTask, perform } from '../state/tasks.ts';
import AppModal from './AppModal.vue';

type Device = MethodResult<'device.connect'>['device'];

const emit = defineEmits<{ close: [] }>();

/** The two things that the device offers on its page for wireless debugging. Each has an address of its own. */
const mode = ref<'pair' | 'connect'>('pair');
const pairing = reactive({ code: '', address: '' });
const address = ref('');
const paired = ref(false);
const task = ref<number>();
const failure = shallowRef<Partial<RpcCallError>>();
const addressField = useTemplateRef('addressField');

const options = (title: string) => ({
  title,
  onStart: (id: number) => {
    failure.value = undefined;
    task.value = id;
  },
  onError: (reason: unknown) => {
    failure.value = reason as RpcCallError;
  },
});

function finish(device: Device): void {
  showDevice(device);
  selectDevice(device.id);
  notify({ kind: 'success', text: `Connected to ${device.name}` });
  emit('close');
}

async function pair(): Promise<void> {
  const target = pairing.address.trim();
  const result = await perform(
    'device.pair',
    { address: target },
    { ...options(`Pairing with ${target}`), onPrompt: async () => pairing.code.replaceAll(/\s/g, '') },
  );
  task.value = undefined;
  if (!result) return;
  if (result.device) return finish(result.device);
  // It could not be found on the network. Only its port is unknown now.
  paired.value = true;
  mode.value = 'connect';
  address.value = target.replace(/\d+$/, '');
  await nextTick();
  addressField.value?.focus();
}

async function connect(): Promise<void> {
  const target = address.value.trim();
  const result = await perform('device.connect', { address: target }, options(`Connecting to ${target}`));
  task.value = undefined;
  if (result) finish(result.device);
}

function close(): void {
  if (task.value !== undefined) cancelTask(task.value);
  emit('close');
}

function choose(choice: typeof mode.value): void {
  mode.value = choice;
  failure.value = undefined;
}
</script>

<template>
  <AppModal title="Connect over Wi-Fi" @close="close" @submit="mode === 'pair' ? pair() : connect()">
    <div class="modes" role="tablist" aria-label="How to connect">
      <button type="button" role="tab" class="plain" :aria-selected="mode === 'pair'" :disabled="task !== undefined" @click="choose('pair')">
        New device
      </button>
      <button type="button" role="tab" class="plain" :aria-selected="mode === 'connect'" :disabled="task !== undefined" @click="choose('connect')">
        Paired before
      </button>
    </div>

    <template v-if="mode === 'pair'">
      <p class="muted">
        On the device, open <b>Developer options</b>, <b>Wireless debugging</b>, and then <b>Pair device with pairing code</b>. Enter what it
        shows. Both have to be on the same network.
      </p>
      <label class="field">
        <span>Pairing code</span>
        <input
          v-model="pairing.code"
          class="mono"
          inputmode="numeric"
          pattern="\s*(\d\s*){6}"
          title="Six digits"
          placeholder="123456"
          autocomplete="off"
          required
          autofocus
        />
      </label>
      <label class="field">
        <span>IP address and port</span>
        <input v-model="pairing.address" class="mono" placeholder="192.168.1.20:41231" autocomplete="off" required />
      </label>
    </template>

    <template v-else>
      <p v-if="paired"><b>Paired.</b> One more step: it could not be found on the network by itself.</p>
      <p class="muted">
        Enter the <b>IP address and port</b> from the page <b>Wireless debugging</b> itself. The port is not the one that was used for pairing, and
        changes when wireless debugging is turned off and on.
      </p>
      <label class="field">
        <span>IP address and port</span>
        <input ref="addressField" v-model="address" class="mono" placeholder="192.168.1.20:37099" autocomplete="off" required autofocus />
      </label>
    </template>

    <div v-if="failure" role="alert" class="failure selectable">
      <p>{{ failure.message }}</p>
      <p class="muted">
        {{
          mode === 'pair'
            ? 'The code and the port are new each time the device shows them.'
            : 'Check that wireless debugging is on. If this computer is new to the device, choose “New device”.'
        }}
      </p>
    </div>

    <template #footer>
      <button type="button" @click="close">Cancel</button>
      <button type="submit" class="primary" :disabled="task !== undefined">
        {{ task === undefined ? (mode === 'pair' ? 'Pair and connect' : 'Connect') : mode === 'pair' ? 'Pairing…' : 'Connecting…' }}
      </button>
    </template>
  </AppModal>
</template>

<style scoped>
.modes {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 3px;
  padding: 3px;
  border-radius: 9px;
  background: var(--hover);
}

.modes [aria-selected="true"]:not(:disabled) {
  background: var(--raised);
  font-weight: 600;
}

.failure {
  padding: 9px 12px;
  border-radius: 8px;
  background: var(--red-soft);
}
</style>
