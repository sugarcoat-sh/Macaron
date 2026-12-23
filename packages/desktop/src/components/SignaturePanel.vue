<script setup lang="ts">
import { X } from '@lucide/vue';
import type { MethodResult } from '@sugarcoat.sh/macaron/rpc';
import { computed, ref } from 'vue';
import { baseName } from '../format.ts';
import { pickTarget } from '../native.ts';
import { showFile } from '../state/actions.ts';
import { call } from '../state/backend.ts';
import { useQuery } from '../state/query.ts';
import { perform } from '../state/tasks.ts';
import QueryState from './QueryState.vue';

const props = defineProps<{ file: string; keys: MethodResult<'key.list'>['keys'] }>();
const emit = defineEmits<{ open: [file: string]; close: [] }>();
const { file } = props;

const { data, error, reload } = useQuery(
  async (signal) => (await call('sign.info', { file }, { signal })).signature,
);
const key = ref('');
const chosen = computed(
  () => key.value || props.keys.find(({ purpose }) => purpose !== 'debug')?.name || props.keys[0]?.name || '',
);

async function sign(replaceSignature: boolean): Promise<void> {
  const extension = /\.\w+$/.exec(file)?.[0] ?? '';
  const name = baseName(file)
    .slice(0, -extension.length)
    .replace(/-(unsigned|signed)$/, '');
  // The dialog asks before replacing a file, which makes `overwrite` a choice of the user.
  const output = await pickTarget('Save signed app', `${name}-signed${extension}`, [
    { name: 'Android app', extensions: [extension.slice(1)] },
  ]);
  if (!output) return;
  const result = await perform(
    'sign',
    { file, key: chosen.value, output, overwrite: true, replaceSignature },
    {
      title: `Signing ${baseName(file)}`,
      done: ({ signature }) => ({
        text: `Signed ${baseName(signature.file)}`,
        action: { label: 'Show', run: () => void showFile(signature.file) },
      }),
    },
  );
  if (result) emit('open', result.signature.file);
}
</script>

<template>
  <section class="panel stack">
    <div class="row">
      <h2 class="spread ellipsis" :title="file">{{ baseName(file) }}</h2>
      <button type="button" class="plain icon" aria-label="Close" @click="emit('close')"><X :size="15" /></button>
    </div>
    <QueryState v-slot="{ data: signature }" :data="data" :error="error" label="Checking its signature…" @retry="reload">
      <p :class="signature.valid ? 'valid' : 'invalid'">
        {{ signature.valid ? 'Signed, and unchanged since.' : signature.signed ? 'Its signature is not valid.' : 'Not signed yet.' }}
      </p>
      <dl v-if="signature.signed" class="facts">
        <dt>Key</dt>
        <dd>{{ signature.key ?? 'Not one of yours' }}</dd>
        <template v-for="certificate of signature.certificates" :key="certificate.sha256">
          <dt>Owner</dt>
          <dd>{{ certificate.subject }}</dd>
          <dt>SHA-256</dt>
          <dd class="mono">{{ certificate.sha256 }}</dd>
        </template>
        <dt>Schemes</dt>
        <dd>{{ signature.schemes.join(', ') }}</dd>
        <template v-if="signature.aligned !== null">
          <dt>Aligned</dt>
          <dd>{{ signature.aligned ? 'Yes, for 16 KB pages too' : 'No' }}</dd>
        </template>
      </dl>
      <ul v-if="signature.problems.length > 0">
        <li v-for="problem of signature.problems" :key="problem" class="invalid selectable">{{ problem }}</li>
      </ul>
      <form v-if="keys.length > 0" class="row" @submit.prevent="sign(signature.signed)">
        <select :value="chosen" aria-label="Key" @change="key = ($event.target as HTMLSelectElement).value">
          <option v-for="{ name } of keys" :key="name">{{ name }}</option>
        </select>
        <button type="submit" :class="{ primary: !signature.signed }">{{ signature.signed ? 'Sign a copy with this key…' : 'Sign…' }}</button>
      </form>
    </QueryState>
  </section>
</template>

<style scoped>
.panel {
  padding: 12px 14px 14px;
}

.valid {
  color: var(--green);
}

.invalid {
  color: var(--red);
}
</style>
