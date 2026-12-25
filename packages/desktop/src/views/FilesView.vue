<script setup lang="ts">
import DeviceGate from '../components/DeviceGate.vue';
import DeviceSelect from '../components/DeviceSelect.vue';
import FileExplorer from '../components/FileExplorer.vue';
import PageLayout from '../components/PageLayout.vue';
</script>

<template>
  <PageLayout title="Files" fill>
    <template #actions><DeviceSelect /></template>
    <DeviceGate v-slot="{ device }"><FileExplorer :device="device.id" /></DeviceGate>
  </PageLayout>
</template>
