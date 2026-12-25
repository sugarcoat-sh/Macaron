<script setup lang="ts">
import DeviceGate from '../components/DeviceGate.vue';
import DeviceSelect from '../components/DeviceSelect.vue';
import LogViewer from '../components/LogViewer.vue';
import PageLayout from '../components/PageLayout.vue';
</script>

<template>
  <PageLayout title="Logs" fill>
    <template #actions><DeviceSelect /></template>
    <DeviceGate v-slot="{ device }"><LogViewer :device="device.id" /></DeviceGate>
  </PageLayout>
</template>
