<script setup lang="ts">
import { reactive } from 'vue';
import { pickFile } from '../native.ts';
import { perform } from '../state/tasks.ts';
import AppModal from './AppModal.vue';

const props = defineProps<{ mode: 'create' | 'import' }>();
const emit = defineEmits<{ close: []; saved: [] }>();

const values = reactive({
  name: '',
  purpose: 'app-signing' as 'app-signing' | 'upload',
  owner: '',
  organization: '',
  country: '',
  keystore: '',
  remember: true,
});

async function chooseKeystore(): Promise<void> {
  values.keystore =
    (await pickFile('Choose a keystore', [
      { name: 'Keystores', extensions: ['jks', 'keystore', 'p12', 'pfx'] },
    ])) ?? values.keystore;
}

/** Passwords are asked for by the backend, one at a time, and never kept here. */
async function save(): Promise<void> {
  const { name, purpose, owner, organization, country, keystore, remember } = values;
  const result =
    props.mode === 'create'
      ? await perform(
          'key.create',
          {
            name,
            purpose,
            owner,
            organization: organization || undefined,
            country: country || undefined,
            remember,
          },
          {
            title: `Creating ${name}`,
            done: { text: `Created ${name}`, detail: 'Back it up. Nobody can restore a lost key.' },
          },
        )
      : await perform(
          'key.import',
          { name, keystore, purpose, remember },
          { title: `Importing ${name}`, done: `Imported ${name}` },
        );
  if (result) emit('saved');
}
</script>

<template>
  <AppModal :title="mode === 'create' ? 'New signing key' : 'Import a signing key'" @close="emit('close')" @submit="save">
    <label v-if="mode === 'import'" class="field">
      <span>Keystore</span>
      <span class="row">
        <input v-model="values.keystore" class="spread mono" placeholder="release.jks" required />
        <button type="button" @click="chooseKeystore">Choose…</button>
      </span>
      <small>It is copied. The original stays as it is.</small>
    </label>
    <label class="field">
      <span>Name</span>
      <input v-model="values.name" placeholder="release" required pattern="[A-Za-z0-9._\-]+" title="Letters, digits, dots, dashes and underscores" />
    </label>
    <fieldset class="field">
      <label class="check"><input v-model="values.purpose" type="radio" value="app-signing" />It signs the app that users install</label>
      <label class="check"><input v-model="values.purpose" type="radio" value="upload" />It signs uploads, and Google Play signs the app</label>
    </fieldset>
    <template v-if="mode === 'create'">
      <label class="field">
        <span>Your name or company</span>
        <input v-model="values.owner" required />
        <small>Part of the certificate, which everyone can read.</small>
      </label>
      <div class="pair">
        <label class="field"><span>Organisation</span><input v-model="values.organization" placeholder="Optional" /></label>
        <label class="field">
          <span>Country</span>
          <input v-model="values.country" placeholder="NL" pattern="[A-Za-z]{2}" title="Two letters, such as NL" size="4" />
        </label>
      </div>
    </template>
    <label class="check"><input v-model="values.remember" type="checkbox" />Remember the password in the keychain of this computer</label>
    <template #footer>
      <button type="button" @click="emit('close')">Cancel</button>
      <button type="submit" class="primary">{{ mode === 'create' ? 'Choose password…' : 'Import' }}</button>
    </template>
  </AppModal>
</template>

<style scoped>
fieldset {
  margin: 0;
  padding: 0;
  border: 0;
}

.pair {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 12px;
}
</style>
