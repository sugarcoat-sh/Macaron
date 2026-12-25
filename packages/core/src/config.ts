import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { MacaronError } from './errors.ts';
import type { Host } from './host.ts';
import { readTextIfExists, writeFileAtomic } from './util.ts';

export const PROJECT_CONFIG_FILE = 'macaron.config.json';

export const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/**
 * Both the project and the user configuration file use this shape. Unknown keys are kept and reported by
 * `config inspect`, so a file written for a newer Macaron still loads.
 */
export const configSchema = z.looseObject({
  $schema: z.string().optional(),
  sdk: z.looseObject({ path: z.string().min(1).optional().describe('Android SDK directory.') }).optional(),
  java: z.looseObject({ home: z.string().min(1).optional().describe('JDK directory.') }).optional(),
  device: z.string().min(1).optional().describe('Default device: an alias, serial or emulator name.'),
  emulator: z
    .looseObject({
      default: z.string().min(1).optional().describe('Emulator started when none is named.'),
      profile: z.string().min(1).optional().describe('Device profile for new emulators, such as pixel_9.'),
      apiLevel: z.number().int().positive().optional().describe('Android API level for new emulators.'),
    })
    .optional(),
  project: z
    .looseObject({
      directory: z
        .string()
        .min(1)
        .optional()
        .describe('Directory of the app project, relative to this file.'),
      module: z
        .string()
        .min(1)
        .optional()
        .describe('Gradle module of the app, such as :app. Needed only when there are several.'),
    })
    .optional(),
  build: z
    .looseObject({
      variant: z.string().min(1).optional().describe('Variant built when none is named, such as freeDebug.'),
    })
    .optional(),
  signing: z
    .looseObject({
      key: z
        .string()
        .min(1)
        .optional()
        .describe('Name of the key to sign with. Never a password, nor the key itself.'),
    })
    .optional(),
  play: z
    .looseObject({
      credentials: z
        .string()
        .min(1)
        .optional()
        .describe(
          'JSON key file of the service account that publishes to Google Play. Keep that file out of the project.',
        ),
    })
    .optional(),
  updates: z
    .looseObject({
      check: z
        .boolean()
        .optional()
        .describe('Whether to look for a newer Macaron once a day, and tell about it. Default: true.'),
    })
    .optional(),
  aliases: z
    .record(z.string().regex(ALIAS_PATTERN), z.string().min(1))
    .optional()
    .describe('Device aliases. Values are ADB serials, or avd:<name> for emulators.'),
});
export type ConfigFile = z.infer<typeof configSchema>;

export const CONFIG_KEYS = [
  'sdk.path',
  'java.home',
  'device',
  'emulator.default',
  'emulator.profile',
  'emulator.apiLevel',
  'project.directory',
  'project.module',
  'build.variant',
  'signing.key',
  'play.credentials',
  'updates.check',
] as const;
export type ConfigKey = (typeof CONFIG_KEYS)[number];

export const configValueSchema = z.object({
  key: z.string(),
  value: z.string(),
  source: z.enum(['option', 'environment', 'project', 'user']),
  origin: z.string().describe('The option, variable or file the value came from.'),
});
export type ConfigValue = z.infer<typeof configValueSchema>;

export type ConfigOverrides = Partial<Record<ConfigKey, string>>;

const ENVIRONMENT: Record<ConfigKey, readonly string[]> = {
  'sdk.path': ['ANDROID_HOME', 'ANDROID_SDK_ROOT'],
  'java.home': ['JAVA_HOME'],
  device: ['MACARON_DEVICE', 'ANDROID_SERIAL'],
  'emulator.default': ['MACARON_EMULATOR'],
  'emulator.profile': [],
  'emulator.apiLevel': [],
  'project.directory': [],
  'project.module': [],
  'build.variant': [],
  'signing.key': ['MACARON_KEY'],
  'play.credentials': ['MACARON_PLAY_CREDENTIALS', 'GOOGLE_APPLICATION_CREDENTIALS'],
  'updates.check': ['MACARON_UPDATES_CHECK'],
};

const PATH_KEYS: ReadonlySet<string> = new Set([
  'sdk.path',
  'java.home',
  'project.directory',
  'play.credentials',
]);
const NUMBER_KEYS: ReadonlySet<string> = new Set(['emulator.apiLevel']);
const BOOLEAN_KEYS: ReadonlySet<string> = new Set(['updates.check']);

interface LoadedFile {
  path: string;
  data: ConfigFile;
}

/** Directory for user-level configuration. */
export function userConfigDirectory(host: Host): string {
  const { env, home, platform } = host;
  if (env.MACARON_CONFIG_DIR) return resolve(host.cwd, env.MACARON_CONFIG_DIR);
  if (platform === 'win32') return join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'Macaron');
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Macaron');
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'macaron');
}

/** Directory for logs and other state that is safe to delete. */
export function stateDirectory(host: Host): string {
  const { env, home, platform } = host;
  if (env.MACARON_CONFIG_DIR) return join(userConfigDirectory(host), 'state');
  if (platform === 'win32') return join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'Macaron');
  if (platform === 'darwin') return join(home, 'Library', 'Logs', 'Macaron');
  return join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'macaron');
}

/** Directory for programs Macaron installed itself: JDKs and tools. */
export function dataDirectory(host: Host): string {
  const { env, home, platform } = host;
  if (env.MACARON_CONFIG_DIR) return join(userConfigDirectory(host), 'data');
  if (platform === 'win32')
    return join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'Macaron', 'data');
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Macaron', 'data');
  return join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'macaron');
}

/** Directory for downloads, which can be deleted at any time. */
export function cacheDirectory(host: Host): string {
  const { env, home, platform } = host;
  if (env.MACARON_CONFIG_DIR) return join(userConfigDirectory(host), 'cache');
  if (platform === 'win32')
    return join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'Macaron', 'cache');
  if (platform === 'darwin') return join(home, 'Library', 'Caches', 'Macaron');
  return join(env.XDG_CACHE_HOME || join(home, '.cache'), 'macaron');
}

function lookup(data: ConfigFile, key: string): string | undefined {
  let current: unknown = data;
  for (const part of key.split('.')) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return ['string', 'number', 'boolean'].includes(typeof current) ? String(current) : undefined;
}

async function load(path: string): Promise<LoadedFile | undefined> {
  const text = await readTextIfExists(path);
  if (text === undefined) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new MacaronError('CONFIG_INVALID', `${path} is not valid JSON: ${(error as Error).message}`, {
      details: { path },
      cause: error,
    });
  }
  const parsed = configSchema.safeParse(json);
  if (!parsed.success) {
    throw new MacaronError('CONFIG_INVALID', `${path} is not valid:\n${z.prettifyError(parsed.error)}`, {
      details: { path },
    });
  }
  return { path, data: parsed.data };
}

/** Layered configuration: options, then environment, then project file, then user file. */
export class Config {
  readonly userFile: string;
  readonly #host: Host;
  readonly #overrides: ConfigOverrides;
  #files: Promise<{ project?: LoadedFile; user?: LoadedFile }> | undefined;

  constructor(host: Host, overrides: ConfigOverrides = {}) {
    this.#host = host;
    this.#overrides = overrides;
    this.userFile = join(userConfigDirectory(host), 'config.json');
  }

  async #load(): Promise<{ project?: LoadedFile; user?: LoadedFile }> {
    this.#files ??= (async () => {
      const [project, user] = await Promise.all([this.#findProject(), load(this.userFile)]);
      return { project, user };
    })();
    return this.#files;
  }

  async #findProject(): Promise<LoadedFile | undefined> {
    for (let directory = this.#host.cwd; ; directory = dirname(directory)) {
      const file = await load(join(directory, PROJECT_CONFIG_FILE));
      if (file || dirname(directory) === directory) return file;
    }
  }

  async projectFile(): Promise<string | undefined> {
    return (await this.#load()).project?.path;
  }

  /** Every layer that sets `key`, highest precedence first. */
  async candidates(key: ConfigKey): Promise<ConfigValue[]> {
    const result: ConfigValue[] = [];
    const override = this.#overrides[key];
    if (override) result.push({ key, value: override, source: 'option', origin: 'command line' });
    for (const variable of ENVIRONMENT[key]) {
      const value = this.#host.env[variable];
      if (value) result.push({ key, value, source: 'environment', origin: variable });
    }
    const { project, user } = await this.#load();
    for (const [source, file] of [
      ['project', project],
      ['user', user],
    ] as const) {
      const value = file && lookup(file.data, key);
      if (file && value) result.push({ key, value, source, origin: file.path });
    }
    return result.map((entry) => {
      if (!PATH_KEYS.has(key) || isAbsolute(entry.value)) return entry;
      const base =
        entry.source === 'project' || entry.source === 'user' ? dirname(entry.origin) : this.#host.cwd;
      return { ...entry, value: resolve(base, entry.value) };
    });
  }

  async get(key: ConfigKey): Promise<ConfigValue | undefined> {
    return (await this.candidates(key))[0];
  }

  /** Aliases from both files. A project alias hides a user alias of the same name. */
  async aliases(): Promise<Record<string, string>> {
    const { project, user } = await this.#load();
    return { ...user?.data.aliases, ...project?.data.aliases };
  }

  async inspect(): Promise<{ values: ConfigValue[]; ignoredKeys: string[] }> {
    const values: ConfigValue[] = [];
    for (const key of CONFIG_KEYS) {
      const value = await this.get(key);
      if (value) values.push(value);
    }
    const { project, user } = await this.#load();
    const ignoredKeys: string[] = [];
    const aliases = new Map<string, ConfigValue>();
    for (const [source, file] of [
      ['user', user],
      ['project', project],
    ] as const) {
      if (!file) continue;
      for (const [alias, value] of Object.entries(file.data.aliases ?? {})) {
        aliases.set(alias, { key: `aliases.${alias}`, value, source, origin: file.path });
      }
      for (const [name, value] of Object.entries(file.data)) {
        if (name === '$schema' || name === 'aliases') continue;
        const leaves =
          typeof value === 'object' && value !== null
            ? Object.keys(value).map((leaf) => `${name}.${leaf}`)
            : [name];
        for (const leaf of leaves) {
          if (!(CONFIG_KEYS as readonly string[]).includes(leaf)) ignoredKeys.push(`${leaf} (${file.path})`);
        }
      }
    }
    return { values: [...values, ...aliases.values()], ignoredKeys };
  }

  /** Writes a new project file in the working directory. Values are given as for `set`. */
  async createProjectFile(values: Record<string, string>): Promise<string> {
    const path = join(this.#host.cwd, PROJECT_CONFIG_FILE);
    await writeFileAtomic(path, '{}\n');
    this.#files = undefined;
    for (const [key, value] of Object.entries(values)) await this.set(key, value, 'project');
    return path;
  }

  /** Sets a value, or removes it when `value` is undefined. Returns the file that was written. */
  async set(key: string, value: string | undefined, scope: 'user' | 'project' = 'user'): Promise<string> {
    const alias = key.startsWith('aliases.') ? key.slice('aliases.'.length) : undefined;
    if (!(CONFIG_KEYS as readonly string[]).includes(key) && !(alias && ALIAS_PATTERN.test(alias))) {
      throw new MacaronError('INVALID_ARGUMENT', `Unknown configuration key "${key}".`, {
        suggestion: `Valid keys: ${CONFIG_KEYS.join(', ')}, aliases.<name>.`,
      });
    }
    const files = await this.#load();
    const path =
      scope === 'user' ? this.userFile : (files.project?.path ?? join(this.#host.cwd, PROJECT_CONFIG_FILE));
    if (value !== undefined && PATH_KEYS.has(key) && !isAbsolute(value)) {
      // Typed relative to the working directory, but read relative to the file.
      const absolute = resolve(this.#host.cwd, value);
      value = scope === 'user' ? absolute : relative(dirname(path), absolute) || '.';
    }
    let stored: string | number | boolean | undefined = value;
    if (value !== undefined && NUMBER_KEYS.has(key)) {
      stored = Number(value);
      if (!Number.isInteger(stored) || stored <= 0) {
        throw new MacaronError('INVALID_ARGUMENT', `${key} has to be a whole number, not "${value}".`);
      }
    }
    if (value !== undefined && BOOLEAN_KEYS.has(key)) {
      if (value !== 'true' && value !== 'false') {
        throw new MacaronError('INVALID_ARGUMENT', `${key} has to be true or false, not "${value}".`);
      }
      stored = value === 'true';
    }
    const data = structuredClone((files[scope]?.data ?? {}) as Record<string, unknown>);
    const [section, leaf] = key.includes('.')
      ? [key.split('.')[0] as string, key.split('.')[1]]
      : [key, undefined];
    if (leaf === undefined) {
      if (value === undefined) delete data[section];
      else data[section] = stored;
    } else {
      const group = { ...(data[section] as Record<string, unknown> | undefined) };
      if (value === undefined) delete group[leaf];
      else group[leaf] = stored;
      if (Object.keys(group).length === 0) delete data[section];
      else data[section] = group;
    }
    await writeFileAtomic(path, `${JSON.stringify(data, null, 2)}\n`, scope === 'user' ? 0o600 : 0o644);
    this.#files = undefined;
    return path;
  }
}
