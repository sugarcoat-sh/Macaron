<script setup lang="ts">
import { Smartphone } from '@lucide/vue';
import { currentDevice, type Device, devices, followDevices } from '../state/devices.ts';
import { go } from '../state/navigation.ts';
import AppSpinner from './AppSpinner.vue';
import EmptyState from './EmptyState.vue';
import ErrorState from './ErrorState.vue';

/** Shows its content for the current device once that can be used, and starts afresh when another one is chosen. */
defineSlots<{ default(props: { device: Device; key?: string }): unknown }>();

const HELP: Partial<Record<Device['status'], string>> = {
  booting: 'Android is still starting.',
  unauthorized: 'Unlock the device and allow USB debugging. The question appears on its screen.',
  offline: 'It does not respond. Reconnect it, or restart it if that does not help.',
  'no-permissions': 'This user may not use the USB device. On Linux, that takes a udev rule for it.',
  recovery: 'Restart it to use it.',
};
</script>

<template>
  <ErrorState v-if="devices.error" :error="devices.error" @retry="followDevices" />
  <AppSpinner v-else-if="!devices.loaded" label="Looking for devices…" />
  <EmptyState
    v-else-if="!currentDevice"
    :icon="Smartphone"
    title="No device connected"
    text="Connect a phone with USB debugging turned on, or start an emulator."
  >
    <button type="button" class="primary" @click="go('emulators')">Emulators</button>
    <button type="button" @click="go('devices')">Connect over Wi-Fi</button>
  </EmptyState>
  <!-- The key has to be on the slot. Vue ignores it on a template around it. -->
  <slot v-else-if="currentDevice.status === 'ready'" :key="currentDevice.id" :device="currentDevice" />
  <EmptyState
    v-else
    :icon="Smartphone"
    :title="`${currentDevice.name} cannot be used yet`"
    :text="HELP[currentDevice.status]"
  >
    <AppSpinner v-if="currentDevice.status === 'booting'" label="Starting…" />
  </EmptyState>
</template>
