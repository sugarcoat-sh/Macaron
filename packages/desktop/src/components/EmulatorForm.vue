<script setup lang="ts">
import type { MethodResult } from '@sugarcoat.sh/macaron/rpc';
import { computed, reactive, watch } from 'vue';
import { call } from '../state/backend.ts';
import { go } from '../state/navigation.ts';
import { useQuery } from '../state/query.ts';
import { perform } from '../state/tasks.ts';
import AppModal from './AppModal.vue';
import QueryState from './QueryState.vue';

const props = defineProps<{ emulator: MethodResult<'emulator.list'>['emulators'][number] | null }>();
const emit = defineEmits<{ close: []; saved: [] }>();

const { emulator } = props;
const values = reactive({
  name: emulator?.name ?? '',
  image: '',
  profile: '',
  ram: emulator?.ramMb ?? ('' as number | ''),
  cores: emulator?.cpuCores ?? ('' as number | ''),
  storage: emulator?.storageMb ?? ('' as number | ''),
});
const optional = (value: number | '') => (value === '' ? undefined : value);

const { data, error, reload } = useQuery(async (signal) => {
  if (emulator) return { images: [], profiles: [] };
  const [{ packages }, { profiles }] = await Promise.all([
    call('sdk.list', {}, { signal }),
    call('emulator.profiles', {}, { signal }),
  ]);
  return {
    images: packages.filter(({ path }) => path.startsWith('system-images;')),
    profiles: profiles.filter(({ tag }) => tag === null),
  };
});

/** `system-images;android-36;google_apis;x86_64` */
function describeImage(path: string): string {
  const [, platform = '', services = '', abi = ''] = path.split(';');
  const kind =
    { default: 'plain Android', google_apis: 'Google APIs', google_apis_playstore: 'Google Play' }[
      services
    ] ?? services;
  return `${platform.replace('android-', 'API ')}, ${kind}, ${abi}`;
}

watch(data, (loaded) => {
  if (!loaded || emulator) return;
  values.image ||= loaded.images.at(-1)?.path ?? '';
  // As good a default as any, and one that is always there.
  values.profile ||=
    (
      loaded.profiles.find(({ id }) => id === 'pixel_9') ??
      loaded.profiles.findLast(({ id }) => id.startsWith('pixel'))
    )?.id ?? '';
});

const suggestedName = computed(() => {
  const api = /android-([\d.]+)/.exec(values.image)?.[1];
  return [values.profile.replaceAll(/[^\w.-]/g, '-') || 'phone', api].filter(Boolean).join('-');
});

async function save(): Promise<void> {
  const hardware = {
    ram: optional(values.ram),
    cores: optional(values.cores),
    storage: optional(values.storage),
  };
  const name = values.name.trim() || suggestedName.value;
  const result = emulator
    ? await perform(
        'emulator.configure',
        { name, ...hardware },
        { complete: true, title: `Changing ${name}`, done: `Changed ${name}` },
      )
    : await perform(
        'emulator.create',
        { name, image: values.image, profile: values.profile || undefined, ...hardware },
        { complete: true, title: `Creating ${name}`, done: `Created ${name}` },
      );
  if (result) emit('saved');
}
</script>

<template>
  <AppModal :title="emulator ? `Hardware of ${emulator.displayName}` : 'New emulator'" @close="emit('close')" @submit="save">
    <QueryState v-slot="{ data: { images, profiles } }" :data="data" :error="error" @retry="reload">
      <template v-if="!emulator">
        <div v-if="images.length === 0" class="stack">
          <p>An emulator needs a system image, which is Android itself. None is installed.</p>
          <div><button type="button" class="primary" @click="go('sdks', 'system-images')">Choose one</button></div>
        </div>
        <template v-else>
          <label class="field">
            <span>Android</span>
            <select v-model="values.image">
              <option v-for="{ path } of images" :key="path" :value="path">{{ describeImage(path) }}</option>
            </select>
          </label>
          <label class="field">
            <span>Device</span>
            <select v-model="values.profile">
              <option v-for="profile of profiles" :key="profile.id" :value="profile.id">{{ profile.name }}</option>
            </select>
            <small>Decides on the size of the screen.</small>
          </label>
          <label class="field">
            <span>Name</span>
            <input v-model="values.name" :placeholder="suggestedName" pattern="[A-Za-z0-9._\-]+" title="Letters, digits, dots, dashes and underscores" />
          </label>
        </template>
      </template>
      <details v-if="emulator || images.length > 0" :open="emulator !== null">
        <summary v-if="!emulator">Hardware</summary>
        <div class="hardware">
          <label class="field">
            <span>Memory</span>
            <span class="row"><input v-model.number="values.ram" type="number" min="512" step="256" placeholder="Default" />MB</span>
          </label>
          <label class="field">
            <span>Storage</span>
            <span class="row"><input v-model.number="values.storage" type="number" min="1024" step="1024" placeholder="Default" />MB</span>
          </label>
          <label class="field">
            <span>Processor cores</span>
            <input v-model.number="values.cores" type="number" min="1" max="64" placeholder="Default" />
          </label>
        </div>
      </details>
    </QueryState>
    <template #footer>
      <button type="button" @click="emit('close')">Cancel</button>
      <button type="submit" class="primary" :disabled="!emulator && !values.image">{{ emulator ? 'Save' : 'Create' }}</button>
    </template>
  </AppModal>
</template>

<style scoped>
.hardware {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 12px;
  padding-top: 10px;
}

.hardware input {
  width: 100%;
  min-width: 0;
}

details[open] > summary {
  margin-bottom: 2px;
}
</style>
