<script setup lang="ts">
import { Upload } from '@lucide/vue';
import ApplicationList from '../components/ApplicationList.vue';
import DeviceGate from '../components/DeviceGate.vue';
import DeviceSelect from '../components/DeviceSelect.vue';
import PageLayout from '../components/PageLayout.vue';
import { chooseAndInstall } from '../state/actions.ts';
import { currentDevice } from '../state/devices.ts';
</script>

<template>
  <PageLayout title="Applications" fill>
    <template #actions>
      <DeviceSelect />
      <button v-if="currentDevice?.status === 'ready'" type="button" class="primary" @click="chooseAndInstall()">
        <Upload :size="15" />Install…
      </button>
    </template>
    <DeviceGate v-slot="{ device }"><ApplicationList :device="device.id" /></DeviceGate>
  </PageLayout>
</template>
