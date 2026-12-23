<script setup lang="ts">
import DeviceGate from '../components/DeviceGate.vue';
import LogViewer from '../components/LogViewer.vue';
import PageLayout from '../components/PageLayout.vue';
</script>

<template>
  <PageLayout title="Logs" fill>
    <DeviceGate v-slot="{ device }"><LogViewer :device="device.id" /></DeviceGate>
  </PageLayout>
</template>
