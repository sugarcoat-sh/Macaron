<script setup lang="ts">
import { Play, ScrollText, Square } from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { formatDate } from '../format.ts';
import { pickDirectory } from '../native.ts';
import { launchApp, showFile } from '../state/actions.ts';
import { call } from '../state/backend.ts';
import { go, viewTarget } from '../state/navigation.ts';
import { useQuery } from '../state/query.ts';
import { perform, tasks } from '../state/tasks.ts';
import ActionMenu, { type MenuItem } from './ActionMenu.vue';
import QueryState from './QueryState.vue';
import VirtualList from './VirtualList.vue';

const props = defineProps<{ device: string }>();
const { device } = props;

const search = ref('');
const system = ref(false);
const selected = ref(viewTarget.value);

const apps = useQuery((signal) => call('app.list', { system: system.value }, { device, signal }), system);
const details = useQuery(
  async (signal) =>
    selected.value === undefined
      ? undefined
      : (await call('app.info', { package: selected.value }, { device, signal })).app,
  selected,
);
/** Details of the app before stay until these are loaded. */
const shown = computed(() =>
  details.data.value?.package === selected.value ? details.data.value : undefined,
);

// Installing can happen from anywhere.
watch(
  () => [...tasks.values()].some(({ title }) => title.startsWith('Installing ')),
  (installing) => {
    if (!installing) void apps.reload();
  },
);

const matches = computed(() => {
  const text = search.value.trim().toLowerCase();
  return (apps.data.value?.apps ?? []).filter((app) => app.package.toLowerCase().includes(text));
});
const permissions = computed(() =>
  (shown.value?.permissions ?? []).toSorted(
    (a, b) => Number(b.runtime) - Number(a.runtime) || a.name.localeCompare(b.name),
  ),
);

async function afterwards(action: Promise<unknown>): Promise<void> {
  await action;
  await details.reload();
}

const launch = (name: string) => afterwards(launchApp(name, device));
const stop = (name: string) =>
  afterwards(perform('app.stop', { package: name }, { device, title: `Stopping ${name}` }));

function setPermission(permission: string, granted: boolean): void {
  if (!selected.value) return;
  const input = { package: selected.value, permission };
  void afterwards(
    perform(granted ? 'app.grant' : 'app.revoke', input, { device, title: 'Changing a permission' }),
  );
}

async function uninstall(name: string): Promise<void> {
  const result = await perform(
    'app.uninstall',
    { package: name },
    { device, title: `Uninstalling ${name}`, confirm: 'Uninstall', done: `Uninstalled ${name}` },
  );
  if (!result) return;
  selected.value = undefined;
  await apps.reload();
}

async function extract(name: string): Promise<void> {
  const output = await pickDirectory('Where to save the APK');
  if (!output) return;
  await perform(
    'app.extract',
    { package: name, output },
    {
      device,
      title: `Copying ${name}`,
      done: ({ files }) => ({
        text: `Saved ${files.length === 1 ? 'the APK' : `${files.length} APKs`}`,
        action: { label: 'Show', run: () => void showFile(files[0] ?? output) },
      }),
    },
  );
}

const actions = (name: string): MenuItem[] => [
  { label: 'Save APK…', run: () => void extract(name) },
  {
    label: 'Clear data…',
    danger: true,
    run: () =>
      void afterwards(
        perform(
          'app.clear',
          { package: name },
          { device, title: `Clearing ${name}`, confirm: 'Clear data', done: 'Cleared its data' },
        ),
      ),
  },
  { label: 'Uninstall…', danger: true, run: () => void uninstall(name) },
];
</script>

<template>
  <div class="columns">
    <div class="side">
      <div class="row filter">
        <input v-model="search" type="search" class="spread" placeholder="Search" aria-label="Search applications" />
        <label class="check"><input v-model="system" type="checkbox" />System</label>
      </div>
      <QueryState :data="apps.data.value" :error="apps.error.value" @retry="apps.reload">
        <p v-if="matches.length === 0" class="muted none">{{ search ? 'Nothing matches.' : 'No apps are installed.' }}</p>
        <VirtualList v-slot="{ item: app }" :items="matches" :row-height="32" :item-key="(app) => app.package">
          <button
            type="button"
            class="plain app ellipsis"
            :title="app.package"
            :aria-pressed="app.package === selected"
            @click="selected = app.package"
          >
            {{ app.package }}
          </button>
        </VirtualList>
      </QueryState>
    </div>
    <div v-if="selected" class="details">
      <div class="row">
        <h2 class="spread ellipsis selectable" :title="selected">{{ selected }}</h2>
        <button type="button" :disabled="shown && !shown.launchActivity" @click="launch(selected)"><Play :size="13" />Launch</button>
        <button v-if="shown?.processes.length" type="button" @click="stop(selected)"><Square :size="12" />Stop</button>
        <button type="button" @click="go('logs', selected)"><ScrollText :size="14" />Logs</button>
        <ActionMenu :items="actions(selected)" label="App actions" />
      </div>
      <QueryState v-slot="{ data: app }" :data="shown" :error="details.error.value" @retry="details.reload">
        <dl class="facts">
          <dt>Version</dt>
          <dd>{{ app.versionName }} ({{ app.versionCode }})</dd>
          <dt>Runs on</dt>
          <dd>API {{ app.minSdk }} and later, made for API {{ app.targetSdk }}</dd>
          <dt>Running</dt>
          <dd>{{ app.processes.length > 0 ? `Yes, process ${app.processes.map(({ pid }) => pid).join(', ')}` : 'No' }}</dd>
          <dt>Debuggable</dt>
          <dd>{{ app.debuggable ? 'Yes' : 'No' }}</dd>
          <template v-if="app.updatedAt">
            <dt>Updated</dt>
            <dd>{{ formatDate(app.updatedAt) }}</dd>
          </template>
          <dt>Installed by</dt>
          <dd>{{ app.installer ?? 'Not a store' }}</dd>
          <dt>Files</dt>
          <dd class="mono"><div v-for="path of app.apkPaths" :key="path">{{ path }}</div></dd>
        </dl>
        <template v-if="permissions.length > 0">
          <h2>Permissions</h2>
          <ul class="permissions">
            <li v-for="permission of permissions" :key="permission.name">
              <label class="check" :title="permission.runtime ? undefined : 'Granted when it was installed. It cannot be changed.'">
                <input
                  type="checkbox"
                  :checked="permission.granted"
                  :disabled="!permission.runtime"
                  @change="setPermission(permission.name, !permission.granted)"
                />
                <span class="mono ellipsis">{{ permission.name.replace('android.permission.', '') }}</span>
              </label>
            </li>
          </ul>
        </template>
      </QueryState>
    </div>
    <p v-else class="muted hint">Choose an app to see more about it.</p>
  </div>
</template>

<style scoped>
.columns {
  display: grid;
  flex: 1;
  grid-template-columns: minmax(220px, 2fr) 3fr;
  gap: 24px;
  min-height: 0;
}

.side {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}

.filter {
  padding: 2px 2px 10px;
}

.app {
  display: block;
  width: 100%;
  text-align: left;
}

.app[aria-pressed="true"] {
  background: var(--selected);
}

.details {
  display: flex;
  flex-direction: column;
  gap: 18px;
  min-width: 0;
  padding: 2px 2px 20px;
  overflow-y: auto;
}

.permissions {
  display: grid;
  gap: 6px;
}

.hint {
  align-self: center;
  padding-bottom: 60px;
  text-align: center;
}

.none {
  padding: 8px 4px;
}
</style>
