import { readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { Config } from './config.ts';
import { MacaronError } from './errors.ts';
import type { Host } from './host.ts';
import type { ProjectKind, ProjectLocation } from './models.ts';
import { isDirectory, isFile, readTextIfExists } from './util.ts';

/** Directories that never contain an app of their own, and can be huge. */
const SKIPPED = new Set(['node_modules', 'build', 'dist', 'out', 'target', 'Pods', 'vendor']);
const SEARCH_DEPTH = 3;

async function firstFile(directory: string, names: readonly string[]): Promise<string | undefined> {
  for (const name of names) if (await isFile(join(directory, name))) return join(directory, name);
  return undefined;
}

async function isGradleRoot(directory: string): Promise<boolean> {
  return (await firstFile(directory, ['settings.gradle', 'settings.gradle.kts'])) !== undefined;
}

/** What kind of app a directory holds, apart from plain Android projects. */
async function frameworkOf(directory: string): Promise<Exclude<ProjectKind, 'native'> | undefined> {
  const capacitor = ['capacitor.config.ts', 'capacitor.config.js', 'capacitor.config.json'];
  if (await firstFile(directory, capacitor)) return 'capacitor';
  if (/^flutter:/m.test((await readTextIfExists(join(directory, 'pubspec.yaml'))) ?? '')) return 'flutter';
  if (await isDirectory(join(directory, 'platforms', 'android'))) {
    if (await isFile(join(directory, 'config.xml'))) return 'cordova';
  }
  const manifest = await readTextIfExists(join(directory, 'package.json'));
  return manifest && /"react-native"\s*:/.test(manifest) ? 'react-native' : undefined;
}

/** Where the Android project of a framework is. Capacitor lets apps choose. */
async function androidDirectory(directory: string, kind: ProjectKind): Promise<string> {
  if (kind === 'cordova') return join(directory, 'platforms', 'android');
  if (kind === 'capacitor') {
    for (const name of ['capacitor.config.ts', 'capacitor.config.js', 'capacitor.config.json']) {
      const text = (await readTextIfExists(join(directory, name))) ?? '';
      const path = /["']?android["']?\s*:\s*\{[^}]*?["']?path["']?\s*:\s*["']([^"']+)["']/.exec(text)?.[1];
      if (path) return resolve(directory, path);
    }
  }
  return join(directory, 'android');
}

const ADD_ANDROID: Record<Exclude<ProjectKind, 'native'>, string> = {
  capacitor: 'Add it with "npx cap add android".',
  cordova: 'Add it with "npx cordova platform add android".',
  flutter: 'Add it with "flutter create --platforms android .".',
  'react-native': 'With Expo, create it with "npx expo prebuild --platform android".',
};

/** Looks at one directory only. `missing` is a framework project whose Android part does not exist yet. */
async function inspect(directory: string): Promise<ProjectLocation | { missing: ProjectKind } | undefined> {
  // Quasar keeps its mobile projects in directories of their own.
  for (const nested of ['', 'src-capacitor', 'src-cordova']) {
    const root = join(directory, nested);
    const kind = await frameworkOf(root);
    if (!kind) continue;
    const gradleRoot = await androidDirectory(root, kind);
    return (await isGradleRoot(gradleRoot)) ? { kind, root: directory, gradleRoot } : { missing: kind };
  }
  if (!(await isGradleRoot(directory))) return undefined;
  // Started from inside the Android part of a framework project.
  for (const parent of [dirname(directory), dirname(dirname(directory))]) {
    const kind = await frameworkOf(parent);
    if (kind && (await androidDirectory(parent, kind)) === directory) {
      return { kind, root: parent, gradleRoot: directory };
    }
  }
  return { kind: 'native', root: directory, gradleRoot: directory };
}

async function searchBelow(directory: string, depth: number): Promise<ProjectLocation[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const found = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIPPED.has(entry.name))
      .map(async (entry) => {
        const child = join(directory, entry.name);
        const project = await inspect(child);
        if (project) return 'missing' in project ? [] : [project];
        return depth > 1 ? searchBelow(child, depth - 1) : [];
      }),
  );
  return found.flat().sort((a, b) => a.root.localeCompare(b.root));
}

/**
 * Finds the Android project to work on: the one configured, else the one the working directory is in, else the
 * only one below it.
 */
export async function findProject(host: Host, config: Config, directory?: string): Promise<ProjectLocation> {
  const configured = directory ? undefined : await config.get('project.directory');
  const start = directory ? resolve(host.cwd, directory) : (configured?.value ?? host.cwd);
  let missing: ProjectKind | undefined;
  for (let current = start; ; current = dirname(current)) {
    const project = await inspect(current);
    if (project && !('missing' in project)) return project;
    if (project) missing ??= project.missing;
    // A directory that was named has to be the project itself.
    if (directory || configured || dirname(current) === current) break;
  }
  if (missing && missing !== 'native') {
    throw new MacaronError('PROJECT_NOT_FOUND', `This ${missing} project has no Android project yet.`, {
      suggestion: ADD_ANDROID[missing],
      details: { directory: start, kind: missing },
    });
  }
  const below = await searchBelow(start, SEARCH_DEPTH);
  const [only] = below;
  if (only && below.length === 1) return only;
  if (below.length > 1) {
    throw new MacaronError('PROJECT_AMBIGUOUS', `There are ${below.length} Android projects in ${start}.`, {
      suggestion: `Choose one with --project, such as --project ${below[0]?.root}, or set project.directory.`,
      details: { projects: below },
    });
  }
  throw new MacaronError('PROJECT_NOT_FOUND', `There is no Android project in ${start}.`, {
    suggestion: configured
      ? `This path is set by ${configured.origin}.`
      : 'Run this inside a project, or name its directory with --project.',
    details: { directory: start },
  });
}

/** Short name of a project for messages and file names. */
export function projectName(project: ProjectLocation): string {
  return basename(project.root).replace(/[^A-Za-z0-9._-]/g, '-') || 'project';
}
