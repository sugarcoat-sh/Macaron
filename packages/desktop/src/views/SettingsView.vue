<script setup lang="ts">
import { CircleAlert, CircleCheck, CircleMinus, CircleX } from '@lucide/vue';
import { computed } from 'vue';
import PageLayout from '../components/PageLayout.vue';
import QueryState from '../components/QueryState.vue';
import UpdateButton from '../components/UpdateButton.vue';
import { setUp } from '../state/actions.ts';
import { backend, call } from '../state/backend.ts';
import { notifyError } from '../state/notices.ts';
import { useQuery } from '../state/query.ts';
import { perform } from '../state/tasks.ts';
import { THEMES, theme } from '../state/theme.ts';
import { checkNow, openRelease, updates } from '../state/updates.ts';

const doctor = useQuery((signal) => call('doctor', {}, { signal }));
const config = useQuery((signal) => call('config.inspect', {}, { signal }));

const ICONS = { pass: CircleCheck, warn: CircleAlert, fail: CircleX, skip: CircleMinus };
const THEME_LABELS = { system: 'Like the system', light: 'Light', dark: 'Dark' };

const SETTINGS = [
  { key: 'sdk.path', label: 'Android SDK', hint: 'Found by itself' },
  { key: 'java.home', label: 'Java', hint: 'Found by itself' },
  { key: 'emulator.default', label: 'Emulator to start', hint: 'The only one, or a choice' },
  { key: 'signing.key', label: 'Key to sign with', hint: 'Asked each time' },
];
const settings = computed(() =>
  SETTINGS.map((setting) => {
    const value = config.data.value?.values.find(({ key }) => key === setting.key);
    // Others come from elsewhere, and cannot be changed here.
    return {
      ...setting,
      value: value?.value ?? '',
      origin: value && value.source !== 'user' ? value.origin : undefined,
    };
  }),
);

const automatic = computed(() => {
  const value = config.data.value?.values.find(({ key }) => key === 'updates.check');
  return {
    on: !['false', '0'].includes(value?.value ?? ''),
    origin: value && value.source !== 'user' ? value.origin : undefined,
  };
});

async function set(key: string, value: string): Promise<void> {
  const options = { title: 'Changing a setting' };
  if (value === '') await perform('config.unset', { key }, options);
  else await perform('config.set', { key, value }, options);
  await Promise.all([config.reload(), doctor.reload()]);
}

async function prepare(): Promise<void> {
  if (await setUp()) await doctor.reload();
}
</script>

<template>
  <PageLayout title="Settings">
    <div class="settings">
      <section class="stack">
        <h2>Appearance</h2>
        <div class="row" role="radiogroup" aria-label="Theme">
          <label v-for="name of THEMES" :key="name" class="check"><input v-model="theme" type="radio" :value="name" />{{ THEME_LABELS[name] }}</label>
        </div>
      </section>

      <section class="stack">
        <h2>Preferences</h2>
        <p class="muted">The command line uses these as well.</p>
        <QueryState :data="config.data.value" :error="config.error.value" @retry="config.reload">
          <label v-for="setting of settings" :key="setting.key" class="field">
            <span>{{ setting.label }}</span>
            <input
              class="mono"
              :value="setting.value"
              :placeholder="setting.hint"
              :disabled="setting.origin !== undefined"
              spellcheck="false"
              @change="set(setting.key, ($event.target as HTMLInputElement).value.trim())"
            />
            <small v-if="setting.origin">Set by {{ setting.origin }}</small>
          </label>
        </QueryState>
      </section>

      <section class="stack">
        <div class="row">
          <h2 class="spread">Updates</h2>
          <button type="button" :disabled="updates.state !== 'idle'" @click="checkNow().catch((error) => notifyError(error, 'Could not look for a new version'))">
            {{ updates.state === 'checking' ? 'Checking…' : 'Check for updates' }}
          </button>
        </div>
        <div class="row">
          <p class="spread selectable">
            Macaron {{ backend.version }}
            <span v-if="updates.version" class="muted newer">Version {{ updates.version }} is available</span>
            <span v-else-if="updates.checkedAt" class="muted">is the newest version</span>
          </p>
          <template v-if="updates.version">
            <button type="button" class="plain" @click="openRelease()">What’s new</button>
            <UpdateButton />
          </template>
        </div>
        <label class="check">
          <input
            type="checkbox"
            :checked="automatic.on"
            :disabled="automatic.origin !== undefined"
            @change="set('updates.check', ($event.target as HTMLInputElement).checked ? '' : 'false')"
          />
          Look for new versions once a day
        </label>
        <small v-if="automatic.origin" class="muted">Set by {{ automatic.origin }}</small>
      </section>

      <section class="stack">
        <div class="row">
          <h2 class="spread">Diagnostics</h2>
          <button type="button" :disabled="doctor.loading.value" @click="doctor.reload">Check again</button>
        </div>
        <QueryState v-slot="{ data: report }" :data="doctor.data.value" :error="doctor.error.value" label="Checking…" @retry="doctor.reload">
          <ul class="panel list">
            <li v-for="check of report.checks" :key="check.id">
              <component :is="ICONS[check.status]" :size="16" :class="check.status" />
              <div class="spread selectable">
                <p><b>{{ check.title }}</b> {{ check.message }}</p>
                <p v-if="check.suggestion" class="muted">{{ check.suggestion }}</p>
              </div>
            </li>
          </ul>
          <div v-if="!report.healthy"><button type="button" class="primary" @click="prepare">Install what is missing…</button></div>
        </QueryState>
      </section>
    </div>
  </PageLayout>
</template>

<style scoped>
.settings {
  display: grid;
  gap: 28px;
  max-width: 700px;
}

.row {
  gap: 18px;
}

.newer {
  margin-left: 8px;
}

.list svg {
  flex: none;
}

.pass {
  color: var(--green);
}

.warn {
  color: var(--amber);
}

.fail {
  color: var(--red);
}

.skip {
  color: var(--muted);
}
</style>
