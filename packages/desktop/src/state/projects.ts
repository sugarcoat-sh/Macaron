/** Projects, what runs in them and how it went. Kept here, as it goes on while another page is shown. */
import type { MethodInput, MethodName, MethodResult, RpcCallError } from '@sugarcoat.sh/macaron/rpc';
import { reactive, ref } from 'vue';
import { baseName } from '../format.ts';
import { call } from './backend.ts';
import { currentView, go } from './navigation.ts';
import { type Notice, notify } from './notices.ts';
import { isStringList, stored } from './storage.ts';
import { type PerformOptions, perform } from './tasks.ts';

export type ProjectInfo = MethodResult<'project.info'>['project'];
export type Build = MethodResult<'project.builds'>['builds'][number];

export interface ProjectState {
  readonly path: string;
  info: ProjectInfo | undefined;
  error: unknown;
  loading: boolean;
  module: string;
  variant: string;
  /** The task that runs. Only one does at a time, as Gradle locks the project. */
  task: number | undefined;
  /** The last build of each variant whose files are still there. */
  builds: Build[];
  tested: MethodResult<'test'>['tests'] | undefined;
  failure: Partial<RpcCallError> | undefined;
}

export const projects = stored<string[]>('projects', [], isStringList);
export const selectedProject = ref(projects.value[0]);

const states = new Map<string, ProjectState>();

export function projectState(path: string): ProjectState {
  const known = states.get(path);
  if (known) return known;
  const state = reactive<ProjectState>({
    path,
    info: undefined,
    error: undefined,
    loading: false,
    module: '',
    variant: '',
    task: undefined,
    builds: [],
    tested: undefined,
    failure: undefined,
  });
  states.set(path, state);
  return state;
}

export function addProject(path: string): void {
  if (!projects.value.includes(path)) projects.value = [path, ...projects.value];
  selectedProject.value = path;
}

export function forgetProject(path: string): void {
  projects.value = projects.value.filter((entry) => entry !== path);
  if (projectState(path).task === undefined) states.delete(path);
  selectedProject.value = projects.value[0];
}

/** Asks Gradle, which takes seconds. */
export async function loadProject(state: ProjectState): Promise<void> {
  if (state.loading) return;
  state.loading = true;
  try {
    state.info = (await call('project.info', { project: state.path })).project;
    state.error = undefined;
  } catch (reason) {
    state.error = reason;
  }
  state.loading = false;
}

export async function loadBuilds(state: ProjectState): Promise<void> {
  try {
    state.builds = (await call('project.builds', { project: state.path })).builds;
  } catch {
    // Loading the project says what is wrong with it.
    state.builds = [];
  }
}

/** Whether the user can see how something in this project goes. */
const isShown = (path: string) => currentView.value === 'builds' && selectedProject.value === path;

export async function runInProject<M extends MethodName & ('build' | 'run' | 'test' | 'clean')>(
  state: ProjectState,
  method: M,
  input: Omit<MethodInput<M>, 'project'>,
  options: PerformOptions<MethodResult<M>> & {
    /** Shown if the user is on another page by then. */
    away?: (result: MethodResult<M>) => string;
  },
): Promise<MethodResult<M> | undefined> {
  if (state.task !== undefined) return undefined;
  state.tested = undefined;
  state.failure = undefined;
  const { away, ...rest } = options;
  const { path } = state;
  const tell = (notice: Pick<Notice, 'kind' | 'text' | 'detail'>) => {
    if (isShown(path)) return;
    const run = () => {
      selectedProject.value = path;
      go('builds');
    };
    notify({ ...notice, action: { label: 'Show', run } });
  };
  const result = await perform(method, { ...input, project: path } as MethodInput<M>, {
    ...rest,
    onStart: (id) => {
      state.task = id;
    },
    onError: (reason) => {
      state.failure = reason as RpcCallError;
      tell({ kind: 'error', text: `${options.title} failed`, detail: baseName(path) });
    },
  });
  state.task = undefined;
  if (result && away) tell({ kind: 'success', text: away(result) });
  await loadBuilds(state);
  return result;
}
