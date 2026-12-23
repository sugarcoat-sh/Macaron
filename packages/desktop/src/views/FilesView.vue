<script setup lang="ts">
import DeviceGate from '../components/DeviceGate.vue';
import FileExplorer from '../components/FileExplorer.vue';
import PageLayout from '../components/PageLayout.vue';
</script>

<template>
  <PageLayout title="Files" fill>
    <DeviceGate v-slot="{ device }"><FileExplorer :device="device.id" /></DeviceGate>
  </PageLayout>
</template>
