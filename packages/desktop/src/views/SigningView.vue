<script setup lang="ts">
import { FileCheck, Import, KeyRound, Plus } from '@lucide/vue';
import type { MethodResult } from '@sugarcoat.sh/macaron/rpc';
import { ref } from 'vue';
import ActionMenu, { type MenuItem } from '../components/ActionMenu.vue';
import EmptyState from '../components/EmptyState.vue';
import KeyForm from '../components/KeyForm.vue';
import PageLayout from '../components/PageLayout.vue';
import QueryState from '../components/QueryState.vue';
import SignaturePanel from '../components/SignaturePanel.vue';
import { formatDate } from '../format.ts';
import { pickFile, pickTarget } from '../native.ts';
import { showFile } from '../state/actions.ts';
import { call } from '../state/backend.ts';
import { useDrop } from '../state/drop.ts';
import { viewTarget } from '../state/navigation.ts';
import { useQuery } from '../state/query.ts';
import { perform } from '../state/tasks.ts';

type Key = MethodResult<'key.list'>['keys'][number];

const { data, error, reload } = useQuery((signal) => call('key.list', {}, { signal }));
const form = ref<'create' | 'import'>();
/** The APK or App Bundle to look at. */
const file = ref(viewTarget.value);

const PURPOSES = {
  'app-signing': 'Signs apps for users',
  upload: 'Signs uploads to Google Play',
  debug: 'For testing only',
};
const SIGNABLE = [{ name: 'Android apps', extensions: ['apk', 'aab'] }];

async function chooseFile(): Promise<void> {
  file.value = (await pickFile('Choose an APK or App Bundle', SIGNABLE)) ?? file.value;
}

useDrop(() => ({
  label: 'Drop an APK or App Bundle to look at its signature',
  drop: ([path]) => {
    if (path && /\.(apk|aab)$/i.test(path)) file.value = path;
  },
}));

async function exportCertificate({ name }: Key): Promise<void> {
  const output = await pickTarget('Save certificate', `${name}.pem`, [
    { name: 'Certificate', extensions: ['pem'] },
  ]);
  if (!output) return;
  await perform(
    'key.export',
    { name, output },
    {
      title: `Exporting the certificate of ${name}`,
      done: ({ file: path }) => ({
        text: 'Saved the certificate',
        action: { label: 'Show', run: () => void showFile(path) },
      }),
    },
  );
}

async function backUp({ name, format }: Key): Promise<void> {
  const output = await pickTarget(
    'Save a copy of the private key',
    `${name}-backup.${format === 'jks' ? 'jks' : 'p12'}`,
  );
  if (!output) return;
  await perform(
    'key.backup',
    { name, output },
    {
      title: `Backing up ${name}`,
      done: { text: `Copied ${name}`, detail: 'Keep it somewhere safe, with its password in another place.' },
    },
  );
}

async function remove({ name }: Key): Promise<void> {
  await perform(
    'key.delete',
    { name },
    { title: `Deleting ${name}`, confirm: 'Delete key', done: `Deleted ${name}` },
  );
  await reload();
}

const actions = (key: Key): MenuItem[] => [
  { label: 'Export certificate…', run: () => void exportCertificate(key) },
  { label: 'Show keystore', run: () => void showFile(key.file) },
  ...(key.purpose === 'debug'
    ? []
    : [
        { label: 'Back up…', run: () => void backUp(key) },
        {
          label: 'Remember password…',
          run: () =>
            void perform(
              'key.remember',
              { name: key.name },
              { title: 'Storing the password', done: 'Stored the password' },
            ),
        },
        {
          label: 'Forget password',
          run: () =>
            void perform(
              'key.forget',
              { name: key.name },
              {
                title: 'Removing the password',
                done: ({ removed }) => (removed ? 'Removed the password' : 'No password was stored'),
              },
            ),
        },
        { label: 'Delete…', danger: true, run: () => void remove(key) },
      ]),
];
</script>

<template>
  <PageLayout title="Signing">
    <template #actions>
      <button type="button" @click="chooseFile"><FileCheck :size="15" />Check or sign a file…</button>
      <button type="button" @click="form = 'import'"><Import :size="15" />Import key…</button>
      <button type="button" class="primary" @click="form = 'create'"><Plus :size="15" />New key</button>
    </template>
    <div class="stack signing">
      <SignaturePanel v-if="file" :key="file" :file="file" :keys="data?.keys ?? []" @open="file = $event" @close="file = undefined" />
      <QueryState v-slot="{ data: { keys } }" :data="data" :error="error" @retry="reload">
        <EmptyState
          v-if="keys.length === 0"
          :icon="KeyRound"
          title="No signing keys yet"
          text="Android installs an app only if it is signed. To update it, the same key is needed again."
        >
          <button type="button" class="primary" @click="form = 'create'">Create one</button>
        </EmptyState>
        <ul v-else class="panel list">
          <li v-for="key of keys" :key="key.name">
            <details class="spread">
              <summary>
                <b>{{ key.name }}</b> <span class="muted">{{ PURPOSES[key.purpose] }}</span>
                <span v-if="key.certificate.expired" class="expired"> Expired</span>
              </summary>
              <dl class="facts">
                <dt>Owner</dt>
                <dd>{{ key.certificate.subject }}</dd>
                <dt>Valid until</dt>
                <dd>{{ formatDate(key.certificate.validUntil) }}</dd>
                <dt>Algorithm</dt>
                <dd>{{ key.certificate.algorithm }}</dd>
                <dt>SHA-256</dt>
                <dd class="mono">{{ key.certificate.sha256 }}</dd>
                <dt>SHA-1</dt>
                <dd class="mono">{{ key.certificate.sha1 }}</dd>
                <dt>Keystore</dt>
                <dd class="mono">{{ key.file }}</dd>
              </dl>
            </details>
            <ActionMenu :items="actions(key)" :label="`Actions for ${key.name}`" />
          </li>
        </ul>
      </QueryState>
    </div>
    <KeyForm v-if="form" :mode="form" @close="form = undefined" @saved="(form = undefined), reload()" />
  </PageLayout>
</template>

<style scoped>
.signing {
  max-width: 860px;
}

.list > li {
  align-items: flex-start;
}

summary {
  padding: 5px 0;
}

.facts {
  padding: 8px 0 8px 16px;
}

.expired {
  color: var(--red);
}
</style>
