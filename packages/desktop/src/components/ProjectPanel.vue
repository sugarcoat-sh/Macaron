<script setup lang="ts">
import { FlaskConical, Hammer, Play } from '@lucide/vue';
import { computed, watch } from 'vue';
import { baseName, formatAgo, formatBytes, formatDuration } from '../format.ts';
import { INSTALLABLE, installApps, showFile } from '../state/actions.ts';
import { backend } from '../state/backend.ts';
import { currentDevice } from '../state/devices.ts';
import { go } from '../state/navigation.ts';
import { type Build, loadBuilds, loadProject, projectState, runInProject } from '../state/projects.ts';
import { cancelTask, tasks } from '../state/tasks.ts';
import ActionMenu from './ActionMenu.vue';
import DeviceSelect from './DeviceSelect.vue';
import QueryState from './QueryState.vue';

const props = defineProps<{ path: string }>();
const emit = defineEmits<{ forget: [] }>();
const project = props.path;
const state = projectState(project);

const reload = () => Promise.all([loadProject(state), loadBuilds(state)]);
// What is known already is shown at once. Gradle takes its time, and seldom has anything new to say.
watch(
  () => backend.state,
  (value) => {
    if (value !== 'ready') return;
    void loadBuilds(state);
    if (!state.info) void loadProject(state);
  },
  { immediate: true },
);

const KINDS = {
  native: 'Android',
  capacitor: 'Capacitor',
  cordova: 'Cordova',
  'react-native': 'React Native',
  flutter: 'Flutter',
};
const apps = computed(() => state.info?.modules.filter(({ type }) => type === 'application') ?? []);
const variants = computed(() => apps.value.find(({ path }) => path === state.module)?.variants ?? []);

watch(
  apps,
  ([first]) => {
    if (first && !apps.value.some(({ path }) => path === state.module)) state.module = first.path;
  },
  { immediate: true },
);
watch(
  variants,
  (names) => {
    if (names.length > 0 && !names.some(({ name }) => name === state.variant))
      state.variant = (names.find(({ buildType }) => buildType === 'debug') ?? names[0])?.name ?? '';
  },
  { immediate: true },
);

const progress = computed(() => (state.task === undefined ? undefined : tasks.get(state.task)));
const busy = computed(() => state.task !== undefined);

interface Problem {
  file: string;
  line: number;
  column: number | null;
  message: string;
}
interface TestFailure {
  className: string;
  name: string;
  message: string;
}
const details = computed(
  () =>
    state.failure?.details as
      | { problems?: Problem[]; failures?: TestFailure[]; logFile?: string }
      | undefined,
);

const selection = () => ({ module: state.module, variant: state.variant });
const device = () => (currentDevice.value?.status === 'ready' ? currentDevice.value.id : undefined);

/** Builds first, unless there is a build to use. */
async function run(build?: Build): Promise<void> {
  const { module, variant } = build ?? selection();
  await runInProject(
    state,
    'run',
    { module, variant, last: build !== undefined },
    {
      device: device(),
      title: `Running ${variant}`,
      done: ({ launch, device: { name } }) => ({
        text: `Launched ${launch.package} on ${name}`,
        action: { label: 'Logs', run: () => go('logs', launch.package) },
      }),
    },
  );
}

const build = (format: 'apk' | 'aab') =>
  runInProject(
    state,
    'build',
    { ...selection(), format },
    { title: `Building ${state.variant}`, away: ({ build: { variant } }) => `Built ${variant}` },
  );

async function test(connected: boolean): Promise<void> {
  const result = await runInProject(
    state,
    'test',
    { ...selection(), connected },
    {
      device: connected ? device() : undefined,
      title: `Testing ${state.variant}`,
      away: ({ tests }) => `${tests.passed} of ${tests.total} tests passed`,
    },
  );
  state.tested = result?.tests;
}

const FORMATS = { apk: 'APK', aab: 'App Bundle' };
</script>

<template>
  <div class="stack project">
    <div class="row">
      <div class="spread">
        <h2 class="ellipsis">{{ baseName(project) }}</h2>
        <p class="muted ellipsis selectable" :title="project">{{ project }}</p>
      </div>
      <ActionMenu
        label="Project actions"
        :items="[
          { label: 'Reload', run: () => void reload(), disabled: state.loading },
          { label: 'Show files', run: () => showFile(project) },
          {
            label: 'Clean',
            disabled: busy,
            run: () => void runInProject(state, 'clean', {}, { title: 'Cleaning', done: 'Removed what was built' }),
          },
          { label: 'Remove from this list', run: () => emit('forget') },
        ]"
      />
    </div>
    <QueryState v-slot="{ data: info }" :data="state.info" :error="state.error" label="Asking Gradle about the project…" @retry="loadProject(state)">
      <p class="muted">{{ KINDS[info.kind] }}, Gradle {{ info.gradleVersion }}</p>
      <p v-if="apps.length === 0">This project has no app, only libraries.</p>
      <div v-else class="panel controls">
        <label v-if="apps.length > 1" class="field">
          <span>App</span>
          <select v-model="state.module">
            <option v-for="app of apps" :key="app.path">{{ app.path }}</option>
          </select>
        </label>
        <label class="field">
          <span>Variant</span>
          <select v-model="state.variant">
            <option v-for="{ name } of variants" :key="name">{{ name }}</option>
          </select>
        </label>
        <label class="field">
          <span>Device</span>
          <DeviceSelect none="Start an emulator" />
        </label>
        <span class="spread" />
        <button type="button" class="primary" title="Builds, installs and launches it" :disabled="busy" @click="run()">
          <Play :size="14" />Run
        </button>
        <button type="button" :disabled="busy" @click="build('apk')"><Hammer :size="14" />Build APK</button>
        <button type="button" :disabled="busy" @click="build('aab')"><Hammer :size="14" />Build bundle</button>
        <button type="button" title="Runs the tests in src/test on this computer" :disabled="busy" @click="test(false)">
          <FlaskConical :size="14" />Unit tests
        </button>
        <button
          type="button"
          title="Runs the instrumented tests in src/androidTest on the device"
          :disabled="busy || !device()"
          @click="test(true)"
        >
          <FlaskConical :size="14" />Device tests
        </button>
      </div>
    </QueryState>

    <div v-if="progress" class="panel state row" role="status">
      <div class="spread">
        <p>{{ progress.title }}</p>
        <p class="muted ellipsis">{{ progress.progress?.message ?? 'Starting…' }}</p>
        <progress :value="progress.progress?.percent ?? undefined" max="100" />
      </div>
      <button type="button" :disabled="progress.cancelling" @click="cancelTask(progress.id)">Cancel</button>
    </div>

    <section v-if="state.failure" class="panel state failed stack" role="alert">
      <template v-if="details?.problems?.length">
        <h2>It does not compile</h2>
        <ul class="stack">
          <li v-for="problem of details.problems" :key="problem.file + problem.line + problem.message" class="selectable">
            <button type="button" class="plain mono file" :title="problem.file" @click="showFile(problem.file)">
              {{ baseName(problem.file) }}:{{ problem.line }}
            </button>
            <p>{{ problem.message }}</p>
          </li>
        </ul>
      </template>
      <template v-else-if="details?.failures?.length">
        <h2>{{ details.failures.length }} failed {{ details.failures.length === 1 ? 'test' : 'tests' }}</h2>
        <ul class="stack">
          <li v-for="test_ of details.failures" :key="test_.className + test_.name" class="selectable">
            <b>{{ test_.name }}</b> <span class="muted">{{ test_.className }}</span>
            <pre>{{ test_.message }}</pre>
          </li>
        </ul>
      </template>
      <template v-else>
        <pre>{{ state.failure.message }}</pre>
        <p v-if="state.failure.suggestion && !details?.logFile" class="muted selectable">{{ state.failure.suggestion }}</p>
      </template>
      <div v-if="details?.logFile"><button type="button" @click="showFile(details.logFile)">Show complete output</button></div>
    </section>

    <section v-if="state.tested" class="panel state">
      <h2>{{ state.tested.passed }} of {{ state.tested.total }} tests passed</h2>
      <p class="muted">
        in {{ formatDuration(state.tested.durationMs) }}{{ state.tested.skipped ? `, ${state.tested.skipped} skipped` : '' }}
      </p>
    </section>

    <section v-if="state.builds.length > 0" class="stack">
      <h2>Latest builds</h2>
      <ul class="panel builds">
        <li v-for="entry of state.builds" :key="entry.module + entry.variant + entry.format">
          <div class="row build">
            <div class="spread">
              <p class="ellipsis">
                <b>{{ entry.variant }}</b> {{ FORMATS[entry.format] }}{{ apps.length > 1 ? ` of ${entry.module}` : '' }}
              </p>
              <p class="muted">Built {{ formatAgo(entry.builtAt) }}, took {{ formatDuration(entry.durationMs) }}</p>
            </div>
            <button v-if="entry.format === 'apk'" type="button" title="Installs and launches it without building" :disabled="busy" @click="run(entry)">
              <Play :size="13" />Run
            </button>
          </div>
          <div v-for="artifact of entry.artifacts" :key="artifact.path" class="row artifact">
            <p class="spread ellipsis muted" :title="artifact.path">
              {{ [baseName(artifact.path), formatBytes(artifact.bytes), artifact.abi, artifact.versionName && `version ${artifact.versionName}`].filter(Boolean).join(', ') }}
            </p>
            <button type="button" class="plain" @click="showFile(artifact.path)">Show</button>
            <button type="button" class="plain" @click="go('signing', artifact.path)">Sign…</button>
            <button v-if="INSTALLABLE.test(artifact.path)" type="button" class="plain" :disabled="!device()" @click="installApps([artifact.path])">
              Install
            </button>
          </div>
        </li>
      </ul>
      <p class="muted">The next build of a variant replaces the one before. Changes to the code since then are not in it.</p>
    </section>
  </div>
</template>

<style scoped>
.project {
  max-width: 900px;
}

.controls {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: flex-end;
  padding: 14px;
}

.state {
  padding: 12px 14px;
}

.failed {
  border-color: var(--red);
}

.failed pre {
  max-height: 320px;
  margin: 0;
  overflow: auto;
  white-space: pre-wrap;
}

.file {
  min-height: 0;
  padding: 1px 4px;
  margin-left: -4px;
  color: var(--red);
}

.builds > li {
  padding: 10px 14px;
}

.builds > li + li {
  border-top: 1px solid var(--border);
}

.artifact {
  gap: 2px;
}

progress {
  width: 100%;
  height: 5px;
  margin-top: 6px;
  accent-color: var(--accent);
}
</style>
