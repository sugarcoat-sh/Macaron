import { resolve } from 'node:path';
import {
  availablePackageSchema,
  CONFIG_KEYS,
  configValueSchema,
  DEFAULT_API_LEVEL,
  DEFAULT_JAVA,
  doctorReportSchema,
  javaInstallationSchema,
  MacaronError,
  packageUpdateSchema,
  SDK_TERMS_URL,
  sdkInfoSchema,
  sdkPackageSchema,
  setupStepSchema,
} from '@sugarcoat.sh/macaron-core';
import { z } from 'zod';
import { type CommandContext, defineCommand } from '../define.ts';
import { completionInstalled, installCompletion } from './completion.ts';
import { sizeText } from './shared.ts';

const packagesField = z
  .array(z.string())
  .min(1)
  .describe('Package paths, such as "platforms;android-36" or emulator.')
  .meta({ placeholder: 'package' });

const acceptLicensesField = z
  .boolean()
  .default(false)
  .describe('Confirm that you accept the Android SDK licence agreement.');

const askForConsent = async ({ prompts }: CommandContext) =>
  prompts?.confirm(`Do you accept the Android SDK licence agreement? ${SDK_TERMS_URL}`);

const INSTALL_ERRORS = [
  'SDK_NOT_FOUND',
  'TOOL_NOT_FOUND',
  'PERMISSION_DENIED',
  'LICENSES_NOT_ACCEPTED',
  'SDK_INSTALL_FAILED',
] as const;

/** Setting up a computer is the one moment to ask about this, and only someone at a terminal can use it. */
async function offerCompletion({ macaron, prompts, options, terminal }: CommandContext): Promise<void> {
  if (!prompts || options.yes) return;
  terminal.endProgress();
  try {
    const completion = await completionInstalled(macaron);
    if (!completion || completion.installed) return;
    if (await prompts.confirm(`Complete macaron commands with the Tab key in ${completion.shell}?`, true)) {
      await installCompletion(completion.shell, macaron);
      terminal.note('Tab completion works in every terminal you open from now on.');
    }
  } catch (error) {
    if (error instanceof MacaronError && error.code === 'OPERATION_CANCELLED') return;
    terminal.note(`Could not set up tab completion: ${(error as Error).message}`);
  }
}

export const setup = defineCommand({
  path: ['setup'],
  summary: 'Install what this computer needs for Android development.',
  description:
    'Uses the Android SDK and Java that are already there, and installs only what is missing: a JDK, the SDK command-line tools, platform tools, ' +
    'a platform, build tools, the emulator and a system image. It can be run again at any time, also after an interruption. ' +
    `The Android SDK is subject to a licence agreement: ${SDK_TERMS_URL}. --yes does not accept it for you.`,
  input: z.object({
    api: z
      .number()
      .int()
      .min(21)
      .optional()
      .describe(`Android API level to set up. ${DEFAULT_API_LEVEL} if nothing is installed yet.`),
    emulator: z
      .enum(['yes', 'no'])
      .default('yes')
      .describe('Whether to install the emulator and a system image.'),
    sdkPath: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Where to install the SDK, or the one to complete. Default: the one in use, or where Android Studio puts it.',
      )
      .meta({ placeholder: 'path' }),
    acceptLicenses: acceptLicensesField,
  }),
  output: z.object({ sdkPath: z.string(), steps: z.array(setupStepSchema) }),
  errors: [
    'LICENSES_NOT_ACCEPTED',
    'PERMISSION_DENIED',
    'DOWNLOAD_FAILED',
    'CHECKSUM_MISMATCH',
    'SDK_INSTALL_FAILED',
    'JAVA_NOT_FOUND',
  ],
  examples: [
    { command: 'macaron setup', description: 'Set up this computer, answering questions along the way' },
    { command: 'macaron setup --dry-run', description: 'See what is missing' },
    {
      command: 'macaron setup --emulator no --accept-licenses --non-interactive',
      description: 'Set up a build server',
    },
  ],
  refine: async (context, input) => {
    const { macaron, prompts, signal, terminal } = context;
    if (input.acceptLicenses !== undefined) return {};
    const plan = await macaron.planSetup({ ...setupOptions(input), signal });
    const missing = plan.steps.filter((step) => step.status === 'missing');
    if (missing.length === 0) return {};
    terminal.note(`To install in ${plan.sdkPath}:`);
    for (const step of missing) terminal.note(`  - ${step.title}`);
    if (missing.every((step) => step.id === 'java')) return {};
    return {
      acceptLicenses: await prompts?.confirm(
        `Do you accept the Android SDK licence agreement? ${SDK_TERMS_URL}`,
      ),
    };
  },
  plan: async ({ macaron, signal }, input) => {
    const { sdkPath, steps } = await macaron.planSetup({ ...setupOptions(input), signal });
    const missing = steps.filter((step) => step.status === 'missing');
    return {
      summary:
        missing.length === 0
          ? 'Nothing is missing.'
          : `Install ${missing.length === 1 ? 'the missing part' : `${missing.length} missing parts`}.`,
      effects: [
        `Android SDK: ${sdkPath}`,
        ...missing.map((step) => `Installs ${step.title} in ${step.location}`),
      ],
    };
  },
  run: async (context, input) => {
    const { macaron, signal, onProgress } = context;
    const { acceptLicenses } = input;
    const result = await macaron.setup({ ...setupOptions(input), acceptLicenses, signal, onProgress });
    await offerCompletion(context);
    return result;
  },
  render: ({ terminal }, { sdkPath, steps }) => {
    for (const step of steps) {
      terminal.line(
        `${terminal.style('green', '✓')} ${step.title}${step.status === 'installed' ? ' installed' : terminal.style('dim', ' already there')}`,
      );
    }
    terminal.line(`Android SDK: ${sdkPath}`);
    const hint = steps.some((step) => step.title === 'emulator')
      ? 'Create an emulator with "macaron emulator create". '
      : '';
    terminal.note(`${hint}Check everything with "macaron doctor".`);
  },
});

function setupOptions(input: Record<string, unknown>) {
  return {
    apiLevel: typeof input.api === 'number' ? input.api : undefined,
    emulator: input.emulator !== 'no',
    sdkPath: typeof input.sdkPath === 'string' ? resolve(input.sdkPath) : undefined,
  };
}

export const doctor = defineCommand({
  path: ['doctor'],
  summary: 'Check the development environment.',
  description:
    'Reports what was found and how to fix what is wrong. Only problems that stop Macaron from working make the environment unhealthy.',
  input: z.object({
    strict: z
      .boolean()
      .default(false)
      .describe('Fail with ENVIRONMENT_UNHEALTHY if a check failed. Meant for CI.'),
  }),
  output: doctorReportSchema,
  errors: ['ENVIRONMENT_UNHEALTHY'],
  examples: [
    { command: 'macaron doctor', description: 'Check everything' },
    { command: 'macaron doctor --strict --json', description: 'Fail a CI job early if the setup is broken' },
  ],
  run: async ({ macaron, signal }, { strict }) => {
    const report = await macaron.doctor({ signal });
    if (strict && !report.healthy) {
      const failed = report.checks.filter((check) => check.status === 'fail');
      throw new MacaronError(
        'ENVIRONMENT_UNHEALTHY',
        failed.map((check) => `${check.title}: ${check.message}`).join('\n'),
        {
          suggestion: failed.find((check) => check.suggestion)?.suggestion ?? undefined,
          details: { checks: report.checks },
        },
      );
    }
    return report;
  },
  render: ({ terminal }, { checks, healthy }) => {
    const symbols = {
      pass: terminal.style('green', '✓'),
      warn: terminal.style('yellow', '!'),
      fail: terminal.style('red', '✗'),
      skip: terminal.style('dim', '-'),
    };
    for (const check of checks) {
      terminal.line(`${symbols[check.status]} ${check.title}: ${check.message}`);
      if (check.suggestion) terminal.line(`    ${terminal.style('dim', check.suggestion)}`);
    }
    const warnings = checks.filter((check) => check.status === 'warn').length;
    const problems = checks.filter((check) => check.status === 'fail').length;
    terminal.line();
    if (!healthy) terminal.line(`${problems} ${problems === 1 ? 'problem' : 'problems'} to fix.`);
    else
      terminal.line(
        warnings === 0
          ? 'Everything looks good.'
          : `Ready to use, with ${warnings} ${warnings === 1 ? 'warning' : 'warnings'}.`,
      );
  },
});

export const sdkInfo = defineCommand({
  path: ['sdk', 'info'],
  summary: 'Show which Android SDK is used and where its tools are.',
  input: z.object({}),
  output: z.object({ sdk: sdkInfoSchema }),
  errors: ['SDK_NOT_FOUND'],
  examples: [{ command: 'macaron sdk info', description: 'Show the SDK in use' }],
  run: async ({ macaron }) => ({ sdk: await macaron.sdk.info() }),
  render: ({ terminal }, { sdk }) =>
    terminal.fields([
      ['path', sdk.path],
      ['found by', sdk.source],
      ...Object.entries(sdk.tools).map(
        ([tool, path]) => [tool, path ?? terminal.style('dim', 'not installed')] as const,
      ),
    ]),
});

export const sdkList = defineCommand({
  path: ['sdk', 'list'],
  summary: 'List installed SDK packages.',
  input: z.object({}),
  output: z.object({ packages: z.array(sdkPackageSchema) }),
  errors: ['SDK_NOT_FOUND'],
  examples: [{ command: 'macaron sdk list', description: 'List installed packages' }],
  run: async ({ macaron }) => ({ packages: await macaron.sdk.packages() }),
  render: ({ terminal }, { packages }) => {
    if (packages.length === 0) terminal.line('No packages are installed.');
    else {
      terminal.table(
        ['PACKAGE', 'VERSION', 'DESCRIPTION'],
        packages.map((entry) => [entry.path, entry.version ?? '', entry.description ?? '']),
      );
    }
  },
});

export const sdkInstall = defineCommand({
  path: ['sdk', 'install'],
  summary: 'Install SDK packages.',
  description:
    `Uses Google's own package manager. Installing requires accepting the Android SDK licence agreement: ${SDK_TERMS_URL}. ` +
    '--yes does not accept it for you.',
  input: z.object({
    packages: packagesField,
    acceptLicenses: acceptLicensesField,
  }),
  positionals: ['packages'],
  output: z.object({ packages: z.array(sdkPackageSchema) }),
  errors: INSTALL_ERRORS,
  examples: [
    { command: 'macaron sdk install emulator platform-tools', description: 'Install two packages' },
    {
      command: 'macaron sdk install "system-images;android-36;google_apis;x86_64" --accept-licenses',
      description: 'Install a system image without being asked',
    },
  ],
  prompt: {
    acceptLicenses: askForConsent,
  },
  plan: async ({ macaron }, { packages }) => ({
    summary: `Install ${packages.join(', ')}.`,
    effects: [`Downloads from Google into ${await macaron.sdk.path()}`],
  }),
  run: async ({ macaron, signal, onProgress }, { packages, acceptLicenses }) => ({
    packages: await macaron.sdk.install(packages, { acceptLicenses, signal, onProgress }),
  }),
  render: ({ terminal }, { packages }) => {
    for (const entry of packages) terminal.success(`Installed ${entry.path} ${entry.version ?? ''}`);
  },
});

export const sdkSearch = defineCommand({
  path: ['sdk', 'search'],
  summary: 'Search the packages Google offers.',
  description: 'Leaves out previews and betas unless --all is given.',
  input: z.object({
    query: z
      .array(z.string())
      .optional()
      .describe('Words that must all appear in the path or description.')
      .meta({ placeholder: 'word' }),
    all: z.boolean().default(false).describe('Include previews and betas.'),
  }),
  positionals: ['query'],
  output: z.object({ packages: z.array(availablePackageSchema) }),
  errors: ['SDK_NOT_FOUND', 'TOOL_NOT_FOUND', 'SDK_INSTALL_FAILED'],
  examples: [
    { command: 'macaron sdk search system-images android-36', description: 'Find system images' },
    { command: 'macaron sdk search ndk --json', description: 'List NDK versions for a script' },
  ],
  run: async ({ macaron, signal }, { query = [], all }) => {
    const words = query.map((word) => word.toLowerCase().replaceAll('/', ';'));
    return {
      packages: (await macaron.sdk.available({ signal })).filter((entry) => {
        const text = `${entry.path} ${entry.description}`.toLowerCase();
        const preview = /-(?:rc|alpha|beta|canary)|rc\d/i.test(`${entry.path} ${entry.version}`);
        return words.every((word) => text.includes(word)) && (all || !preview);
      }),
    };
  },
  render: ({ terminal }, { packages }) => {
    if (packages.length === 0) terminal.line('Nothing was found.');
    else {
      terminal.table(
        ['PACKAGE', 'VERSION', 'INSTALLED', 'DESCRIPTION'],
        packages.map((entry) => [
          entry.path,
          entry.version,
          entry.installed === null ? '' : terminal.style('green', entry.installed),
          entry.description,
        ]),
      );
    }
  },
});

const updateText = (update: { path: string; from: string | null; to: string }) =>
  `${update.path} ${update.from ?? 'unknown'} → ${update.to}`;

export const sdkUpdate = defineCommand({
  path: ['sdk', 'update'],
  summary: 'Update SDK packages.',
  description:
    'Updates the packages named, or all that have a newer version. Platforms and build tools of other versions are separate packages, ' +
    'so install those with "macaron sdk install".',
  input: z.object({
    packages: packagesField.min(0).optional().describe('Packages to update. Default: all of them.'),
    acceptLicenses: acceptLicensesField,
  }),
  positionals: ['packages'],
  output: z.object({ updates: z.array(packageUpdateSchema) }),
  errors: [...INSTALL_ERRORS, 'SDK_PACKAGE_NOT_FOUND'],
  examples: [
    { command: 'macaron sdk update --dry-run', description: 'See what is out of date' },
    { command: 'macaron sdk update emulator platform-tools', description: 'Update two packages' },
  ],
  refine: async ({ macaron, prompts, signal, terminal }, input) => {
    if (input.acceptLicenses !== undefined) return {};
    const updates = await macaron.sdk.updates({ signal });
    if (updates.length === 0) return {};
    for (const update of updates) terminal.note(updateText(update));
    return {
      acceptLicenses: await prompts?.confirm(
        `Do you accept the Android SDK licence agreement? ${SDK_TERMS_URL}`,
      ),
    };
  },
  plan: async ({ macaron, signal }, { packages = [] }) => {
    const wanted = packages.map((name) => name.replaceAll('/', ';'));
    const updates = (await macaron.sdk.updates({ signal })).filter(
      (entry) => wanted.length === 0 || wanted.includes(entry.path),
    );
    return {
      summary:
        updates.length === 0
          ? 'Everything is up to date.'
          : `Update ${updates.length} ${updates.length === 1 ? 'package' : 'packages'}.`,
      effects: updates.map(updateText),
    };
  },
  run: async ({ macaron, signal, onProgress }, { packages = [], acceptLicenses }) => ({
    updates: await macaron.sdk.update(packages, { acceptLicenses, signal, onProgress }),
  }),
  render: ({ terminal }, { updates }) => {
    if (updates.length === 0) terminal.line('Everything is up to date.');
    for (const update of updates) terminal.success(`Updated ${updateText(update)}`);
  },
});

export const sdkUninstall = defineCommand({
  path: ['sdk', 'uninstall'],
  summary: 'Remove SDK packages.',
  input: z.object({ packages: packagesField }),
  positionals: ['packages'],
  output: z.object({ packages: z.array(sdkPackageSchema) }),
  destructive: true,
  errors: [
    'SDK_NOT_FOUND',
    'TOOL_NOT_FOUND',
    'PERMISSION_DENIED',
    'SDK_PACKAGE_NOT_FOUND',
    'SDK_INSTALL_FAILED',
    'CONFIRMATION_REQUIRED',
  ],
  examples: [{ command: 'macaron sdk uninstall "build-tools;35.0.0"', description: 'Remove an old version' }],
  suggest: {
    packages: async ({ macaron }) =>
      (await macaron.sdk.packages()).map(({ path, description }) => ({
        value: path,
        hint: description ?? undefined,
      })),
  },
  plan: async ({ macaron, signal }, { packages }) => {
    const wanted = new Set(packages.map((name) => name.replaceAll('/', ';')));
    const affected = (await macaron.emulators.list({ signal })).filter(
      (emulator) => emulator.systemImage !== null && wanted.has(emulator.systemImage),
    );
    return {
      summary: `Remove ${[...wanted].join(', ')}.`,
      effects: [
        `Deletes files from ${await macaron.sdk.path()}`,
        ...affected.map((emulator) => `The emulator ${emulator.name} will no longer start`),
      ],
    };
  },
  run: async ({ macaron, signal, onProgress }, { packages }) => ({
    packages: await macaron.sdk.uninstall(packages, { signal, onProgress }),
  }),
  render: ({ terminal }, { packages }) => {
    for (const entry of packages) terminal.success(`Removed ${entry.path}`);
  },
});

export const javaInstall = defineCommand({
  path: ['java', 'install'],
  summary: 'Install a JDK.',
  description:
    "Downloads Eclipse Temurin into Macaron's own directory and verifies its checksum. Nothing else on this computer changes, " +
    'and JAVA_HOME is not touched.',
  input: z.object({
    version: z
      .number()
      .int()
      .min(8)
      .default(DEFAULT_JAVA)
      .describe('Major Java version, such as 17, 21 or 25.'),
    use: z.boolean().default(false).describe('Also make it the one that runs Android tools.'),
  }),
  positionals: ['version'],
  output: z.object({ java: javaInstallationSchema }),
  errors: ['JAVA_NOT_FOUND', 'DOWNLOAD_FAILED', 'CHECKSUM_MISMATCH', 'TOOL_NOT_FOUND'],
  examples: [
    { command: 'macaron java install', description: `Install Java ${DEFAULT_JAVA}` },
    { command: 'macaron java install 17 --use', description: 'Install Java 17 and switch to it' },
  ],
  plan: async ({ macaron, signal }, { version, use }) => {
    const release = await macaron.java.release(version, { signal });
    return {
      summary: `Install Temurin ${release.name}.`,
      effects: [
        `Downloads ${sizeText(release.bytes)} from ${new URL(release.url).host}`,
        `Unpacks it in ${macaron.java.directory}`,
        ...(use ? [`Sets java.home in ${macaron.config.userFile}`] : []),
      ],
    };
  },
  run: async ({ macaron, signal, onProgress }, { version, use }) => {
    const java = await macaron.java.install(version, { signal, onProgress });
    if (!use) return { java };
    await macaron.config.set('java.home', java.home);
    macaron.java.refresh();
    return { java: await macaron.java.current() };
  },
  render: ({ terminal }, { java }) => {
    terminal.success(`Installed Java ${java.version ?? ''} in ${java.home}`);
    if (!java.selected) terminal.note(`Another one is in use. Switch with "macaron java use ${java.home}".`);
  },
});

export const javaList = defineCommand({
  path: ['java', 'list'],
  summary: 'List Java installations.',
  input: z.object({}),
  output: z.object({ installations: z.array(javaInstallationSchema) }),
  examples: [{ command: 'macaron java list', description: 'List every JDK found' }],
  run: async ({ macaron }) => ({ installations: await macaron.java.list() }),
  render: ({ terminal }, { installations }) => {
    if (installations.length === 0) terminal.line('No Java installation was found.');
    else {
      terminal.table(
        ['', 'VERSION', 'VENDOR', 'HOME', 'FOUND BY'],
        installations.map((entry) => [
          entry.selected ? terminal.style('green', '*') : '',
          entry.version ?? 'unknown',
          entry.vendor ?? '',
          entry.home,
          entry.source,
        ]),
      );
    }
  },
});

export const javaInfo = defineCommand({
  path: ['java', 'info'],
  summary: 'Show the Java installation used to run Android tools.',
  input: z.object({}),
  output: z.object({ java: javaInstallationSchema }),
  errors: ['JAVA_NOT_FOUND'],
  examples: [{ command: 'macaron java info', description: 'Show the JDK in use' }],
  run: async ({ macaron }) => ({ java: await macaron.java.current() }),
  render: ({ terminal }, { java }) =>
    terminal.fields([
      ['version', java.version ?? 'unknown'],
      ['vendor', java.vendor],
      ['home', java.home],
      ['found by', java.source],
    ]),
});

export const javaUse = defineCommand({
  path: ['java', 'use'],
  summary: 'Choose the Java installation used to run Android tools.',
  description: 'Saved in the user configuration. JAVA_HOME takes precedence when it is set.',
  input: z.object({
    home: z.string().min(1).describe('JDK directory. See "macaron java list".').meta({ placeholder: 'path' }),
  }),
  positionals: ['home'],
  output: z.object({ java: javaInstallationSchema, file: z.string() }),
  errors: ['JAVA_NOT_FOUND'],
  examples: [{ command: 'macaron java use /usr/lib/jvm/java-21-openjdk', description: 'Use a specific JDK' }],
  prompt: {
    home: async ({ macaron, prompts }) => {
      const installations = await macaron.java.list();
      if (installations.length === 0) return undefined;
      return prompts?.select(
        'Which Java?',
        installations.map((entry) => ({
          value: entry.home,
          label: entry.version ?? 'unknown',
          hint: entry.home,
        })),
      );
    },
  },
  plan: async ({ macaron }, { home }) => ({
    summary: `Use Java from ${home}.`,
    effects: [`Sets java.home in ${macaron.config.userFile}`],
  }),
  run: async ({ macaron }, { home }) => {
    const java = await macaron.java.inspect(home);
    if (!java) throw new MacaronError('JAVA_NOT_FOUND', `There is no Java installation at ${home}.`);
    return { java: { ...java, selected: true }, file: await macaron.config.set('java.home', home) };
  },
  render: ({ terminal }, { java }) => terminal.success(`Using Java ${java.version ?? ''} from ${java.home}`),
});

const keyField = z
  .string()
  .min(1)
  .describe(`One of ${CONFIG_KEYS.join(', ')} or aliases.<name>.`)
  .meta({ placeholder: 'key' });
const projectField = z
  .boolean()
  .default(false)
  .describe('Write to the project file, macaron.config.json, instead of the user file.');

export const configInspect = defineCommand({
  path: ['config', 'inspect'],
  summary: 'Show the effective configuration and where each value came from.',
  description: 'Precedence: command line, environment variables, project file, user file.',
  input: z.object({}),
  output: z.object({
    values: z.array(configValueSchema),
    ignoredKeys: z.array(z.string()),
    files: z.object({ user: z.string(), project: z.string().nullable() }),
  }),
  errors: ['CONFIG_INVALID'],
  examples: [{ command: 'macaron config inspect', description: 'Find out which setting wins' }],
  run: async ({ macaron }) => ({
    ...(await macaron.config.inspect()),
    files: { user: macaron.config.userFile, project: (await macaron.config.projectFile()) ?? null },
  }),
  render: ({ terminal }, { values, ignoredKeys, files }) => {
    if (values.length === 0) terminal.line('Nothing is configured. Everything is detected automatically.');
    else {
      terminal.table(
        ['KEY', 'VALUE', 'FROM'],
        values.map((entry) => [entry.key, entry.value, `${entry.source}: ${entry.origin}`]),
      );
    }
    for (const key of ignoredKeys) terminal.note(`Unknown key ignored: ${key}`);
    terminal.note(`\nUser file: ${files.user}\nProject file: ${files.project ?? 'none'}`);
  },
});

export const configGet = defineCommand({
  path: ['config', 'get'],
  summary: 'Print one configuration value.',
  input: z.object({ key: keyField }),
  positionals: ['key'],
  output: z.object({ key: z.string(), value: z.string().nullable(), origin: z.string().nullable() }),
  errors: ['CONFIG_INVALID'],
  examples: [{ command: 'macaron config get sdk.path', description: 'Print the configured SDK path' }],
  run: async ({ macaron }, { key }) => {
    const entry = (await macaron.config.inspect()).values.find((value) => value.key === key);
    if (!entry && !(CONFIG_KEYS as readonly string[]).includes(key) && !key.startsWith('aliases.')) {
      throw new MacaronError('INVALID_ARGUMENT', `Unknown configuration key "${key}".`, {
        suggestion: `Valid keys: ${CONFIG_KEYS.join(', ')}, aliases.<name>.`,
      });
    }
    return { key, value: entry?.value ?? null, origin: entry?.origin ?? null };
  },
  render: ({ terminal }, { value }) => {
    if (value !== null) terminal.line(value);
  },
});

export const configSet = defineCommand({
  path: ['config', 'set'],
  summary: 'Change a configuration value.',
  input: z.object({ key: keyField, value: z.string().min(1).describe('New value.'), project: projectField }),
  positionals: ['key', 'value'],
  output: z.object({ key: z.string(), value: z.string(), file: z.string() }),
  errors: ['CONFIG_INVALID'],
  examples: [
    { command: 'macaron config set sdk.path ~/Android/Sdk', description: 'Choose the Android SDK' },
    {
      command: 'macaron config set emulator.default pixel-9 --project',
      description: 'Share a setting with your team',
    },
  ],
  plan: async (_, { key, value, project }) => ({
    summary: `Set ${key} to ${value} in the ${project ? 'project' : 'user'} configuration.`,
    effects: [],
  }),
  run: async ({ macaron }, { key, value, project }) => ({
    key,
    value,
    file: await macaron.config.set(key, value, project ? 'project' : 'user'),
  }),
  render: ({ terminal }, { key, value, file }) => terminal.success(`Set ${key} to ${value} in ${file}`),
});

export const configUnset = defineCommand({
  path: ['config', 'unset'],
  summary: 'Remove a configuration value.',
  input: z.object({ key: keyField, project: projectField }),
  positionals: ['key'],
  output: z.object({ key: z.string(), file: z.string() }),
  errors: ['CONFIG_INVALID'],
  examples: [{ command: 'macaron config unset device', description: 'Stop using a default device' }],
  plan: async (_, { key, project }) => ({
    summary: `Remove ${key} from the ${project ? 'project' : 'user'} configuration.`,
    effects: [],
  }),
  run: async ({ macaron }, { key, project }) => ({
    key,
    file: await macaron.config.set(key, undefined, project ? 'project' : 'user'),
  }),
  render: ({ terminal }, { key, file }) => terminal.success(`Removed ${key} from ${file}`),
});
