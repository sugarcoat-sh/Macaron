<script setup lang="ts">
import { FlaskConical, Hammer, Play } from '@lucide/vue';
import type { MethodInput, MethodResult, RpcCallError } from '@sugarcoat.sh/macaron/rpc';
import { computed, ref, shallowRef, watch } from 'vue';
import { baseName, formatBytes, formatDuration } from '../format.ts';
import { INSTALLABLE, installApps, showFile } from '../state/actions.ts';
import { call } from '../state/backend.ts';
import { currentDevice } from '../state/devices.ts';
import { go } from '../state/navigation.ts';
import { useQuery } from '../state/query.ts';
import { cancelTask, type PerformOptions, perform, tasks } from '../state/tasks.ts';
import ActionMenu from './ActionMenu.vue';
import QueryState from './QueryState.vue';

const props = defineProps<{ path: string }>();
const emit = defineEmits<{ forget: [] }>();
const project = props.path;

const { data, error, reload } = useQuery(
  async (signal) => (await call('project.info', { project }, { signal })).project,
);

const KINDS = {
  native: 'Android',
  capacitor: 'Capacitor',
  cordova: 'Cordova',
  'react-native': 'React Native',
  flutter: 'Flutter',
};
const apps = computed(() => data.value?.modules.filter(({ type }) => type === 'application') ?? []);
const modulePath = ref('');
const variant = ref('');
const variants = computed(() => apps.value.find(({ path }) => path === modulePath.value)?.variants ?? []);

watch(apps, ([first]) => {
  if (!modulePath.value && first) modulePath.value = first.path;
});
watch(variants, (names) => {
  if (!names.some(({ name }) => name === variant.value))
    variant.value = (names.find(({ buildType }) => buildType === 'debug') ?? names[0])?.name ?? '';
});

/** What happened last. Only one thing runs at a time, as Gradle locks the project. */
const task = ref<number>();
const progress = computed(() => (task.value === undefined ? undefined : tasks.get(task.value)));
const built = shallowRef<MethodResult<'build'>['build']>();
const tested = shallowRef<MethodResult<'test'>['tests']>();
const failure = shallowRef<Partial<RpcCallError>>();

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
    failure.value?.details as
      | { problems?: Problem[]; failures?: TestFailure[]; logFile?: string }
      | undefined,
);

async function start<M extends 'build' | 'run' | 'test' | 'clean'>(
  method: M,
  input: MethodInput<M>,
  options: PerformOptions<MethodResult<M>>,
): Promise<MethodResult<M> | undefined> {
  built.value = undefined;
  tested.value = undefined;
  failure.value = undefined;
  const result = await perform(method, input, {
    ...options,
    onStart: (id) => {
      task.value = id;
    },
    onError: (reason) => {
      failure.value = reason as RpcCallError;
    },
  });
  task.value = undefined;
  return result;
}

const selection = () => ({ project, module: modulePath.value, variant: variant.value });
const device = () => (currentDevice.value?.status === 'ready' ? currentDevice.value.id : undefined);

async function run(): Promise<void> {
  const result = await start('run', selection(), {
    device: device(),
    title: `Running ${variant.value}`,
    done: ({ launch, device: { name } }) => ({
      text: `Launched ${launch.package} on ${name}`,
      action: { label: 'Logs', run: () => go('logs', launch.package) },
    }),
  });
  built.value = result?.build;
}

async function build(format: 'apk' | 'aab'): Promise<void> {
  built.value = (
    await start('build', { ...selection(), format }, { title: `Building ${variant.value}` })
  )?.build;
}

async function test(connected: boolean): Promise<void> {
  const options = { device: connected ? device() : undefined, title: `Testing ${variant.value}` };
  tested.value = (await start('test', { ...selection(), connected }, options))?.tests;
}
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
          { label: 'Reload', run: reload },
          { label: 'Show files', run: () => showFile(project) },
          {
            label: 'Clean',
            disabled: progress !== undefined,
            run: () => void start('clean', { project }, { title: 'Cleaning', done: 'Removed what was built' }),
          },
          { label: 'Remove from this list', run: () => emit('forget') },
        ]"
      />
    </div>
    <QueryState v-slot="{ data: info }" :data="data" :error="error" label="Asking Gradle about the project…" @retry="reload">
      <p class="muted">{{ KINDS[info.kind] }}, Gradle {{ info.gradleVersion }}</p>
      <p v-if="apps.length === 0">This project has no app, only libraries.</p>
      <div v-else class="panel controls">
        <label v-if="apps.length > 1" class="field">
          <span>App</span>
          <select v-model="modulePath">
            <option v-for="app of apps" :key="app.path">{{ app.path }}</option>
          </select>
        </label>
        <label class="field">
          <span>Variant</span>
          <select v-model="variant">
            <option v-for="{ name } of variants" :key="name">{{ name }}</option>
          </select>
        </label>
        <span class="spread" />
        <button type="button" class="primary" :disabled="progress !== undefined" @click="run"><Play :size="14" />Run</button>
        <button type="button" :disabled="progress !== undefined" @click="build('apk')"><Hammer :size="14" />Build APK</button>
        <button type="button" :disabled="progress !== undefined" @click="build('aab')"><Hammer :size="14" />Build bundle</button>
        <button type="button" :disabled="progress !== undefined" @click="test(false)"><FlaskConical :size="14" />Test</button>
        <button type="button" :disabled="progress !== undefined || !device()" title="Instrumented tests" @click="test(true)">
          <FlaskConical :size="14" />Test on device
        </button>
      </div>
    </QueryState>

    <div v-if="progress && task !== undefined" class="panel state row" role="status">
      <div class="spread">
        <p>{{ progress.title }}</p>
        <p class="muted ellipsis">{{ progress.progress?.message ?? 'Starting…' }}</p>
        <progress :value="progress.progress?.percent ?? undefined" max="100" />
      </div>
      <button type="button" :disabled="progress.cancelling" @click="cancelTask(task)">Cancel</button>
    </div>

    <section v-if="failure" class="panel state failed stack" role="alert">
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
        <pre>{{ failure.message }}</pre>
        <p v-if="failure.suggestion && !details?.logFile" class="muted selectable">{{ failure.suggestion }}</p>
      </template>
      <div v-if="details?.logFile"><button type="button" @click="showFile(details.logFile)">Show complete output</button></div>
    </section>

    <section v-if="tested" class="panel state">
      <h2>{{ tested.passed }} of {{ tested.total }} tests passed</h2>
      <p class="muted">
        in {{ formatDuration(tested.durationMs) }}{{ tested.skipped ? `, ${tested.skipped} skipped` : '' }}
      </p>
    </section>

    <section v-if="built" class="panel">
      <p class="state">Built {{ built.variant }} in {{ formatDuration(built.durationMs) }}</p>
      <ul class="list artifacts">
        <li v-for="artifact of built.artifacts" :key="artifact.path">
          <div class="spread">
            <p class="ellipsis" :title="artifact.path">{{ baseName(artifact.path) }}</p>
            <p class="muted">
              {{ [formatBytes(artifact.bytes), artifact.abi, artifact.versionName && `version ${artifact.versionName}`].filter(Boolean).join(', ') }}
            </p>
          </div>
          <button type="button" @click="showFile(artifact.path)">Show</button>
          <button type="button" @click="go('signing', artifact.path)">Sign…</button>
          <button v-if="INSTALLABLE.test(artifact.path)" type="button" :disabled="!device()" @click="installApps([artifact.path])">Install</button>
        </li>
      </ul>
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

.artifacts {
  border-top: 1px solid var(--border);
}

progress {
  width: 100%;
  height: 5px;
  margin-top: 6px;
  accent-color: var(--accent);
}
</style>
