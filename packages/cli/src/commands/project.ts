import { relative, resolve } from 'node:path';
import {
  appLaunchSchema,
  buildFormatSchema,
  buildResultSchema,
  deviceSchema,
  logEntrySchema,
  MacaronError,
  PROJECT_CONFIG_FILE,
  type Project,
  projectInfoSchema,
  projectLocationSchema,
  savedBuildSchema,
  testResultSchema,
  type VariantSelection,
} from '@sugarcoat.sh/macaron-core';
import { z } from 'zod';
import { type CommandContext, defineCommand } from '../define.ts';
import { formatEntry } from './debug.ts';
import { DEVICE_ERRORS, dateText, sizeText, suggestEmulators } from './shared.ts';

const PROJECT_ERRORS = [
  'PROJECT_NOT_FOUND',
  'PROJECT_AMBIGUOUS',
  'GRADLE_NOT_FOUND',
  'JAVA_NOT_FOUND',
  'SDK_NOT_FOUND',
  'BUILD_FAILED',
] as const;

const VARIANT_ERRORS = [
  'MODULE_NOT_FOUND',
  'MODULE_AMBIGUOUS',
  'VARIANT_NOT_FOUND',
  'VARIANT_AMBIGUOUS',
] as const;

const projectField = z
  .string()
  .min(1)
  .optional()
  .describe('Project directory. Default: the project around or below the current directory.')
  .meta({ placeholder: 'path' });

const gradleArgsField = z
  .array(z.string())
  .refine((args) => args[0]?.startsWith('-'), 'Options for Gradle start with a dash')
  .optional()
  .describe('Options passed on to Gradle, after --.')
  .meta({ placeholder: 'gradle-option' });

const variantFields = {
  variant: z
    .string()
    .optional()
    .describe('Variant, such as freeDebug. See "macaron project info".')
    .meta({ placeholder: 'name' }),
  release: z.boolean().default(false).describe('Use the release variant.'),
  debug: z.boolean().default(false).describe('Use the debug variant. This is the default.'),
  module: z
    .string()
    .optional()
    .describe('Gradle module, such as :app. Needed when there are several apps.')
    .meta({ placeholder: 'path' }),
};

interface VariantInput {
  project?: string;
  module?: string;
  variant?: string;
  release?: boolean;
  debug?: boolean;
}

/** Finds the project, letting the user pick when there are several. */
async function openProject(context: CommandContext, directory: string | undefined): Promise<Project> {
  try {
    return await context.macaron.project(directory);
  } catch (error) {
    if (!(error instanceof MacaronError) || error.code !== 'PROJECT_AMBIGUOUS' || !context.prompts)
      throw error;
    const projects = z.array(projectLocationSchema).parse(error.details?.projects);
    const root = await context.prompts.select(
      'Which project?',
      projects.map((entry) => ({
        value: entry.root,
        label: relative(process.cwd(), entry.root),
        hint: entry.kind,
      })),
    );
    return context.macaron.project(root);
  }
}

/** Combines options and configuration. */
async function variantDefaults(
  { macaron: { config } }: CommandContext,
  input: VariantInput,
): Promise<VariantSelection> {
  if (input.release && input.debug) {
    throw new MacaronError('INVALID_ARGUMENT', 'Pass either --release or --debug.');
  }
  const buildType = input.release ? 'release' : input.debug ? 'debug' : undefined;
  return {
    module: input.module ?? (await config.get('project.module'))?.value,
    // The configured variant is a default. Asking for release or debug is more specific.
    variant: input.variant ?? (buildType ? undefined : (await config.get('build.variant'))?.value),
    buildType,
  };
}

/** Lets the user choose where that leaves a choice. */
async function chooseVariant(
  context: CommandContext,
  project: Project,
  input: VariantInput,
): Promise<VariantSelection> {
  const { prompts, signal, onProgress } = context;
  const selection = await variantDefaults(context, input);
  for (;;) {
    try {
      const { module, variant } = await project.select(selection, { signal, onProgress });
      return { module: module.path, variant: variant.name };
    } catch (error) {
      if (!(error instanceof MacaronError) || !prompts) throw error;
      const choices = z.array(z.string());
      context.terminal.endProgress();
      if (error.code === 'MODULE_AMBIGUOUS') {
        const modules = choices.parse(error.details?.modules);
        selection.module = await prompts.select(
          'Which app?',
          modules.map((value) => ({ value, label: value })),
        );
      } else if (error.code === 'VARIANT_AMBIGUOUS') {
        const variants = choices.parse(error.details?.variants);
        selection.variant = await prompts.select(
          'Which variant?',
          variants.map((value) => ({ value, label: value })),
        );
      } else throw error;
    }
  }
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

export const projectInfo = defineCommand({
  path: ['project', 'info'],
  summary: 'Show the modules and variants of an Android project.',
  description:
    'Finds native Gradle projects, and the Android part of Capacitor, Cordova, Quasar, React Native and Flutter projects. ' +
    'Loads the project with Gradle, which can take a while the first time.',
  input: z.object({ project: projectField }),
  output: z.object({ project: projectInfoSchema }),
  errors: PROJECT_ERRORS,
  examples: [
    { command: 'macaron project info', description: 'See what can be built here' },
    {
      command: 'macaron project info --project apps/mobile --json',
      description: 'List variants for a script',
    },
  ],
  run: async (context, { project }) => ({
    project: await (await openProject(context, project)).info({
      signal: context.signal,
      onProgress: context.onProgress,
    }),
  }),
  render: ({ terminal }, { project }) => {
    terminal.fields([
      ['project', project.root],
      ['type', project.kind],
      ['android', project.gradleRoot === project.root ? null : project.gradleRoot],
      ['gradle', project.gradleVersion],
    ]);
    terminal.line();
    terminal.table(
      ['MODULE', 'TYPE', 'VARIANT', 'APPLICATION ID'],
      project.modules.flatMap((module) =>
        module.variants.map((variant, index) => [
          index === 0 ? module.path : '',
          index === 0 ? module.type : '',
          variant.name,
          module.type === 'application' ? (variant.applicationId ?? '') : '',
        ]),
      ),
    );
  },
});

export const projectBuilds = defineCommand({
  path: ['project', 'builds'],
  summary: 'List the last build of each variant.',
  description:
    'Those that Macaron made, as far as their files are still there. The next build of a variant replaces them, and "macaron clean" ' +
    'deletes them. Whether the sources have changed since is not checked. Does not run Gradle.',
  input: z.object({ project: projectField }),
  output: z.object({ builds: z.array(savedBuildSchema) }),
  errors: ['PROJECT_NOT_FOUND', 'PROJECT_AMBIGUOUS'],
  examples: [{ command: 'macaron project builds', description: 'See what can be installed right away' }],
  run: async (context, { project }) => ({ builds: await (await openProject(context, project)).builds() }),
  render: ({ terminal }, { builds }) => {
    if (builds.length === 0) {
      terminal.line('There are no earlier builds.');
      terminal.note('Make one with "macaron build".');
      return;
    }
    terminal.table(
      ['MODULE', 'VARIANT', 'BUILT', 'SIZE', 'FILE'],
      builds.flatMap(({ module, variant, builtAt, artifacts }) =>
        artifacts.map(({ path, bytes }) => [
          module,
          variant,
          dateText(builtAt),
          sizeText(bytes),
          relative(process.cwd(), path),
        ]),
      ),
    );
  },
});

export const build = defineCommand({
  path: ['build'],
  summary: 'Build an app.',
  description:
    "Uses the project's own Gradle wrapper and changes nothing in the project besides its build directories. " +
    'Everything Gradle prints is kept in a log file. For Capacitor and similar projects, build and sync the web part first.',
  input: z.object({
    ...variantFields,
    format: buildFormatSchema.default('apk').describe('apk to install, aab for Google Play.'),
    project: projectField,
    gradleArgs: gradleArgsField,
  }),
  positionals: ['gradleArgs'],
  output: z.object({ build: buildResultSchema }),
  errors: [...PROJECT_ERRORS, ...VARIANT_ERRORS, 'ARTIFACT_NOT_FOUND'],
  examples: [
    { command: 'macaron build', description: 'Build the debug APK' },
    { command: 'macaron build --release --format aab', description: 'Build an App Bundle for release' },
    { command: 'macaron build --variant freeDebug -- --offline', description: 'Pass an option to Gradle' },
  ],
  run: async (context, input) => {
    const { signal, onProgress } = context;
    const project = await openProject(context, input.project);
    const selection = await chooseVariant(context, project, input);
    const { format, gradleArgs } = input;
    return { build: await project.build({ ...selection, format, gradleArgs, signal, onProgress }) };
  },
  render: ({ terminal }, { build: result }) => {
    terminal.success(`Built ${result.variant} in ${seconds(result.durationMs)}`);
    for (const artifact of result.artifacts) {
      terminal.line(
        `${artifact.path} (${sizeText(artifact.bytes)}${artifact.abi ? `, ${artifact.abi}` : ''})`,
      );
    }
  },
});

const runSchema = z.object({
  device: deviceSchema,
  build: buildResultSchema.partial({ logFile: true }),
  launch: appLaunchSchema,
});

export const run = defineCommand({
  path: ['run'],
  summary: 'Build an app, install it and launch it.',
  description:
    'Uses the connected device, or starts an emulator if there is none. The emulator boots while the app is built. ' +
    'With --logs, prints what the app logs until cancelled, and with --json one JSON object per line.',
  input: z.object({
    ...variantFields,
    emulator: z
      .string()
      .optional()
      .describe('Run on this emulator, starting it if needed.')
      .meta({ placeholder: 'name' }),
    acceleration: z
      .enum(['auto', 'off'])
      .default('auto')
      .describe('"off" starts the emulator with software emulation, which is very slow.'),
    last: z
      .boolean()
      .default(false)
      .describe('Use the last build instead of building again. It lacks what was changed since.'),
    logs: z.boolean().default(false).describe('Follow the logs of the app after launching it.'),
    project: projectField,
    gradleArgs: gradleArgsField,
  }),
  positionals: ['gradleArgs'],
  output: runSchema,
  event: z.object({
    type: z.enum(['launched', 'log']),
    run: runSchema.optional().describe('Set when type is launched.'),
    entry: logEntrySchema.optional().describe('Set when type is log.'),
  }),
  usesDevice: true,
  errors: [
    ...PROJECT_ERRORS,
    ...VARIANT_ERRORS,
    'ARTIFACT_NOT_FOUND',
    ...DEVICE_ERRORS.filter((code) => code !== 'SDK_NOT_FOUND'),
    'EMULATOR_NOT_FOUND',
    'EMULATOR_START_FAILED',
    'DEVICE_WAIT_TIMEOUT',
    'APP_INSTALL_FAILED',
    'APP_LAUNCH_FAILED',
  ],
  suggest: { emulator: suggestEmulators() },
  examples: [
    { command: 'macaron run', description: 'Build and run the debug variant' },
    { command: 'macaron run --last', description: 'Install and launch the last build again' },
    {
      command: 'macaron run --emulator pixel-9 --logs',
      description: 'Run on an emulator and follow the logs',
    },
    {
      command: 'macaron run --variant freeDebug --device test-phone --json',
      description: 'Run from a script',
    },
  ],
  streams: (input) => input.logs,
  stream: async function* (context, input) {
    const { device, ...result } = await launch(context, input);
    yield { type: 'launched' as const, run: { ...result, device: device.summary } };
    const { launch: started } = result;
    const logs = device.logs.stream({
      app: started.package,
      // Reaches back to the launch, whose first messages would otherwise be missed.
      since: (started.totalTimeMs ?? 0) + 3000,
      signal: context.signal,
    });
    for await (const entry of logs) yield { type: 'log' as const, entry };
  },
  renderEvent: ({ terminal }, event) => {
    if (event.run) terminal.success(`Launched ${event.run.launch.package} on ${event.run.device.name}`);
    if (event.entry) terminal.line(formatEntry(terminal, event.entry));
  },
  run: async (context, input) => {
    const { device, ...result } = await launch(context, input);
    return { ...result, device: device.summary };
  },
  render: ({ terminal }, { device, launch: started, build: result }) => {
    terminal.success(
      result.logFile === undefined
        ? `Installed ${result.variant}, built ${dateText(result.builtAt)}`
        : `Built ${result.variant} in ${seconds(result.durationMs)}`,
    );
    terminal.success(`Launched ${started.package} on ${device.name}`);
    terminal.note(`Follow its logs with "macaron logs --app ${started.package} --follow".`);
  },
});

async function launch(
  context: CommandContext,
  input: VariantInput & {
    emulator?: string;
    acceleration?: 'auto' | 'off';
    last?: boolean;
    gradleArgs?: string[];
  },
) {
  const { macaron, options, signal, onProgress } = context;
  if (input.emulator !== undefined && options.device !== undefined) {
    throw new MacaronError('INVALID_ARGUMENT', 'Pass either --device or --emulator.');
  }
  const project = await openProject(context, input.project);
  // Asking Gradle which variants there are takes longer than all of the rest.
  const selection = input.last
    ? await variantDefaults(context, input)
    : await chooseVariant(context, project, input);
  let device: Awaited<ReturnType<CommandContext['device']>> | undefined;
  if (input.emulator === undefined) {
    device = await context.device().catch((error: unknown) => {
      // Without any device, one of the emulators is started.
      if (error instanceof MacaronError && error.code === 'NO_DEVICES') return undefined;
      throw error;
    });
  }
  return macaron.run({
    ...selection,
    project,
    device,
    emulator: input.emulator ?? (device ? undefined : await pickEmulator(context)),
    acceleration: input.acceleration,
    last: input.last,
    bootTimeout: options.timeout,
    gradleArgs: input.gradleArgs,
    signal,
    onProgress,
  });
}

/** Asks which emulator to start when there is a choice that the configuration does not settle. */
async function pickEmulator({
  macaron,
  prompts,
  signal,
  terminal,
}: CommandContext): Promise<string | undefined> {
  if (!prompts || (await macaron.config.get('emulator.default'))) return undefined;
  const emulators = await macaron.emulators.list({ signal });
  if (emulators.length < 2) return undefined;
  terminal.endProgress();
  return prompts.select(
    'No device is connected. Which emulator should be started?',
    emulators.map((entry) => ({
      value: entry.name,
      label: entry.name,
      hint: `API ${entry.apiLevel ?? '?'}`,
    })),
  );
}

export const test = defineCommand({
  path: ['test'],
  summary: 'Run the tests of an app or library.',
  description:
    'Runs unit tests on this computer, or with --connected instrumented tests on a device, where the app stays installed. ' +
    'Failed tests are listed in the error, with their stack traces in its details.',
  input: z.object({
    ...variantFields,
    connected: z.boolean().default(false).describe('Run instrumented tests on a device.'),
    project: projectField,
    gradleArgs: gradleArgsField,
  }),
  positionals: ['gradleArgs'],
  output: z.object({ tests: testResultSchema }),
  usesDevice: true,
  errors: [
    ...PROJECT_ERRORS,
    ...VARIANT_ERRORS,
    'TESTS_FAILED',
    ...DEVICE_ERRORS.filter((code) => code !== 'SDK_NOT_FOUND'),
  ],
  examples: [
    { command: 'macaron test', description: 'Run the unit tests' },
    {
      command: 'macaron test --connected --device pixel-9',
      description: 'Run instrumented tests on a device',
    },
    { command: 'macaron test --module :core --json', description: 'Test a library' },
  ],
  run: async (context, input) => {
    const { signal, onProgress } = context;
    const project = await openProject(context, input.project);
    const selection = await chooseVariant(context, project, input);
    let device: string | undefined;
    if (input.connected) {
      const target = await context.device();
      await target.assertReady(signal);
      device = target.id;
    }
    return {
      tests: await project.test({ ...selection, device, gradleArgs: input.gradleArgs, signal, onProgress }),
    };
  },
  render: ({ terminal }, { tests }) => {
    if (tests.total === 0) terminal.line(`${tests.module} has no tests for ${tests.variant}.`);
    else {
      terminal.success(
        `${tests.passed} passed${tests.skipped > 0 ? `, ${tests.skipped} skipped` : ''} in ${seconds(tests.durationMs)}`,
      );
    }
  },
});

export const clean = defineCommand({
  path: ['clean'],
  summary: 'Delete what Gradle built.',
  input: z.object({ project: projectField, gradleArgs: gradleArgsField }),
  positionals: ['gradleArgs'],
  output: z.object({ project: projectLocationSchema, logFile: z.string() }),
  errors: PROJECT_ERRORS,
  examples: [{ command: 'macaron clean', description: 'Start the next build from scratch' }],
  plan: async (context, { project }) => ({
    summary: `Clean ${(await openProject(context, project)).location.gradleRoot}.`,
    effects: ['Deletes its build directories, which the next build creates again'],
  }),
  run: async (context, input) => {
    const { signal, onProgress } = context;
    const project = await openProject(context, input.project);
    const { logFile } = await project.clean({ gradleArgs: input.gradleArgs, signal, onProgress });
    return { project: project.location, logFile };
  },
  render: ({ terminal }, { project }) => terminal.success(`Cleaned ${project.gradleRoot}`),
});

export const configInit = defineCommand({
  path: ['config', 'init'],
  summary: `Create ${PROJECT_CONFIG_FILE} for a project.`,
  description:
    'Records the project directory, and the variant if there is a choice, so that everyone on the team builds the same. ' +
    'Meant to be kept in version control. It never holds passwords or keys.',
  input: z.object({
    project: projectField,
    variant: variantFields.variant,
  }),
  output: z.object({ file: z.string(), values: z.record(z.string(), z.string()) }),
  errors: [...PROJECT_ERRORS, ...VARIANT_ERRORS, 'FILE_EXISTS', 'CONFIG_INVALID'],
  examples: [
    { command: 'macaron config init', description: 'Set up the project in this directory' },
    { command: 'macaron config init --variant freeDebug', description: 'Choose the default variant' },
  ],
  plan: async (context, { project }) => ({
    summary: `Create ${resolve(PROJECT_CONFIG_FILE)}.`,
    effects: [`Points to ${(await openProject(context, project)).location.root}`],
  }),
  run: async (context, input) => {
    const { config } = context.macaron;
    const existing = await config.projectFile();
    if (existing) {
      throw new MacaronError('FILE_EXISTS', `${existing} exists already.`, {
        suggestion: 'Change it with "macaron config set <key> <value> --project".',
        details: { path: existing },
      });
    }
    const project = await openProject(context, input.project);
    const { variant } = await chooseVariant(context, project, input);
    const values: Record<string, string> = {};
    const directory = relative(process.cwd(), project.location.root) || '.';
    const { module, variant: chosen } = await project.select({ variant });
    if (directory !== '.') values['project.directory'] = directory;
    // Only worth writing down where another one could have been meant.
    if (module.variants.filter((entry) => entry.buildType === chosen.buildType).length > 1 || input.variant) {
      values['build.variant'] = chosen.name;
    }
    const file = await config.createProjectFile(values);
    return { file, values };
  },
  render: ({ terminal }, { file, values }) => {
    terminal.success(`Created ${file}`);
    for (const [key, value] of Object.entries(values)) terminal.line(`${key} = ${value}`);
  },
});
