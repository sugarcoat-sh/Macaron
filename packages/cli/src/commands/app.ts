import {
  apkInfoSchema,
  appInfoSchema,
  appLaunchSchema,
  appPermissionSchema,
  appSchema,
} from '@sugarcoat.sh/macaron-core';
import { z } from 'zod';
import { defineCommand } from '../define.ts';
import { DEVICE_ERRORS, packageField, pickApp } from './shared.ts';

const APP_ERRORS = [...DEVICE_ERRORS, 'APP_NOT_FOUND'] as const;
const permissionField = z
  .string()
  .min(1)
  .describe('Permission name. "camera" is short for android.permission.CAMERA.')
  .meta({ placeholder: 'permission' });

export const appList = defineCommand({
  path: ['app', 'list'],
  summary: 'List installed apps.',
  input: z.object({ system: z.boolean().default(false).describe('Include apps that came with the device.') }),
  output: z.object({ apps: z.array(appSchema) }),
  usesDevice: true,
  errors: DEVICE_ERRORS,
  examples: [
    { command: 'macaron app list', description: 'List the apps you installed' },
    { command: 'macaron app list --system --json', description: 'List everything, for scripts' },
  ],
  run: async (context, { system }) => ({
    apps: await (await context.device()).apps.list({ system, signal: context.signal }),
  }),
  render: ({ terminal }, { apps }) => {
    if (apps.length === 0) terminal.line('No apps are installed.');
    else {
      terminal.table(
        ['PACKAGE', 'VERSION CODE'],
        apps.map((app) => [app.package, String(app.versionCode ?? '')]),
      );
    }
  },
});

export const appInfo = defineCommand({
  path: ['app', 'info'],
  summary: 'Show version, processes and other details of an app.',
  input: z.object({ package: packageField }),
  positionals: ['package'],
  output: z.object({ app: appInfoSchema }),
  usesDevice: true,
  errors: APP_ERRORS,
  examples: [{ command: 'macaron app info com.example.app', description: 'Describe an installed app' }],
  prompt: { package: pickApp },
  run: async (context, input) => ({
    app: await (await context.device()).apps.info(input.package, { signal: context.signal }),
  }),
  render: ({ terminal }, { app }) =>
    terminal.fields([
      ['package', app.package],
      ['version', `${app.versionName ?? '?'} (${app.versionCode ?? '?'})`],
      ['sdk', `min ${app.minSdk ?? '?'}, target ${app.targetSdk ?? '?'}`],
      ['debuggable', app.debuggable ? 'yes' : 'no'],
      ['activity', app.launchActivity],
      ['processes', app.processes.map((entry) => `${entry.name} (${entry.pid})`).join(', ') || 'not running'],
      ['installed', app.installedAt],
      ['updated', app.updatedAt],
      ['installer', app.installer],
      [
        'permissions',
        `${app.permissions.filter((entry) => entry.granted).length} of ${app.permissions.length} granted`,
      ],
      ['apk', app.apkPaths.join(', ')],
    ]),
});

export const appInstall = defineCommand({
  path: ['app', 'install'],
  aliases: ['install'],
  summary: 'Install or update an app.',
  description:
    'Takes an APK, all split APKs of one app or a directory holding them, an App Bundle (.aab) or an APK set (.apks). ' +
    'An app that is already installed is updated and keeps its data. Bundles need bundletool, which is downloaded the first time.',
  input: z.object({
    files: z
      .array(z.string())
      .min(1)
      .describe('APK, .aab or .apks file, several split APKs, or a directory of them.')
      .meta({ placeholder: 'apk' }),
    grantPermissions: z.boolean().default(false).describe('Grant every runtime permission the app asks for.'),
    allowDowngrade: z
      .boolean()
      .default(false)
      .describe('Allow replacing a newer version of a debuggable app.'),
    allowTest: z.boolean().default(false).describe('Allow APKs marked testOnly.'),
  }),
  positionals: ['files'],
  output: z.object({
    app: apkInfoSchema.nullable().describe('Read from the APK. Null when no build-tools are installed.'),
    files: z.array(z.string()),
    device: z.string(),
  }),
  usesDevice: true,
  errors: [
    ...DEVICE_ERRORS,
    'FILE_NOT_FOUND',
    'UNSUPPORTED_ARTIFACT',
    'APP_INSTALL_FAILED',
    'DOWNLOAD_FAILED',
    'JAVA_NOT_FOUND',
  ],
  examples: [
    { command: 'macaron app install app-debug.apk', description: 'Install or update an app' },
    {
      command: 'macaron app install app-release.aab',
      description: 'Try an App Bundle as Google Play would install it',
    },
    {
      command: 'macaron app install app.apk --grant-permissions --device pixel-9 --json',
      description: 'Prepare a test run',
    },
  ],
  plan: async (context, { files }) => ({
    summary: `Install ${files.join(', ')} on ${(await context.device()).name}.`,
    effects: ['Updates the app if it is installed, keeping its data'],
  }),
  run: async (context, { files, ...options }) => {
    const device = await context.device();
    const result = await device.apps.install(files, {
      ...options,
      signal: context.signal,
      onProgress: context.onProgress,
    });
    return { ...result, device: device.id };
  },
  render: ({ terminal }, { app, files, device }) => {
    terminal.success(
      app
        ? `Installed ${app.package} ${app.versionName ?? ''} on ${device}`
        : `Installed ${files.join(', ')} on ${device}`,
    );
    if (app?.launchActivity) terminal.note(`Launch it with "macaron app launch ${app.package}".`);
  },
});

export const appUninstall = defineCommand({
  path: ['app', 'uninstall'],
  summary: 'Remove an app and its data.',
  input: z.object({
    package: packageField,
    keepData: z.boolean().default(false).describe('Leave the data of the app on the device.'),
  }),
  positionals: ['package'],
  output: z.object({ package: z.string(), dataKept: z.boolean(), device: z.string() }),
  usesDevice: true,
  destructive: true,
  errors: [...APP_ERRORS, 'APP_UNINSTALL_FAILED', 'CONFIRMATION_REQUIRED'],
  examples: [
    { command: 'macaron app uninstall', description: 'Pick an app to remove' },
    { command: 'macaron app uninstall com.example.app --yes', description: 'Remove it without being asked' },
  ],
  prompt: { package: pickApp },
  plan: async (context, input) => ({
    summary: `Uninstall ${input.package} from ${(await context.device()).name}.`,
    effects: [input.keepData ? 'Keeps its data on the device' : 'Deletes all of its data permanently'],
  }),
  run: async (context, input) => {
    const device = await context.device();
    await device.apps.uninstall(input.package, { keepData: input.keepData, signal: context.signal });
    return { package: input.package, dataKept: input.keepData, device: device.id };
  },
  render: ({ terminal }, result) =>
    terminal.success(`Uninstalled ${result.package}${result.dataKept ? ', keeping its data' : ''}`),
});

export const appLaunch = defineCommand({
  path: ['app', 'launch'],
  aliases: ['launch'],
  summary: 'Launch an app.',
  description: 'Opens the activity the launcher would, or brings the app to the front if it is running.',
  input: z.object({
    package: packageField,
    activity: z
      .string()
      .optional()
      .describe('Activity to open instead, such as .SettingsActivity.')
      .meta({ placeholder: 'name' }),
  }),
  positionals: ['package'],
  output: z.object({ launch: appLaunchSchema, device: z.string() }),
  usesDevice: true,
  errors: [...APP_ERRORS, 'APP_LAUNCH_FAILED'],
  examples: [
    { command: 'macaron app launch com.example.app', description: 'Open an app' },
    {
      command: 'macaron app launch com.example.app --activity .DebugActivity',
      description: 'Open a specific screen',
    },
  ],
  prompt: { package: pickApp },
  plan: async (context, input) => ({
    summary: `Launch ${input.package} on ${(await context.device()).name}.`,
    effects: [],
  }),
  run: async (context, input) => {
    const device = await context.device();
    const launch = await device.apps.launch(input.package, {
      activity: input.activity,
      signal: context.signal,
    });
    return { launch, device: device.id };
  },
  render: ({ terminal }, { launch }) =>
    terminal.success(
      `Launched ${launch.package}${launch.totalTimeMs === null ? '' : ` in ${launch.totalTimeMs} ms`}`,
    ),
});

export const appStop = defineCommand({
  path: ['app', 'stop'],
  summary: 'Stop an app. Its data is kept.',
  input: z.object({ package: packageField }),
  positionals: ['package'],
  output: z.object({ package: z.string(), device: z.string() }),
  usesDevice: true,
  errors: APP_ERRORS,
  examples: [{ command: 'macaron app stop com.example.app', description: 'Force an app to stop' }],
  prompt: { package: pickApp },
  plan: async (context, input) => ({
    summary: `Stop ${input.package} on ${(await context.device()).name}.`,
    effects: ['Ends all of its processes', 'Keeps its data'],
  }),
  run: async (context, input) => {
    const device = await context.device();
    await device.apps.stop(input.package, { signal: context.signal });
    return { package: input.package, device: device.id };
  },
  render: ({ terminal }, result) => terminal.success(`Stopped ${result.package}`),
});

export const appRestart = defineCommand({
  path: ['app', 'restart'],
  summary: 'Stop an app and launch it again. Its data is kept.',
  input: z.object({ package: packageField }),
  positionals: ['package'],
  output: z.object({ launch: appLaunchSchema, device: z.string() }),
  usesDevice: true,
  errors: [...APP_ERRORS, 'APP_LAUNCH_FAILED'],
  examples: [{ command: 'macaron app restart com.example.app', description: 'Start an app afresh' }],
  prompt: { package: pickApp },
  plan: async (context, input) => ({
    summary: `Restart ${input.package} on ${(await context.device()).name}.`,
    effects: ['Keeps its data'],
  }),
  run: async (context, input) => {
    const device = await context.device();
    return {
      launch: await device.apps.restart(input.package, { signal: context.signal }),
      device: device.id,
    };
  },
  render: ({ terminal }, { launch }) => terminal.success(`Restarted ${launch.package}`),
});

export const appClear = defineCommand({
  path: ['app', 'clear'],
  summary: 'Delete all data of an app, as if it had just been installed.',
  input: z.object({ package: packageField }),
  positionals: ['package'],
  output: z.object({ package: z.string(), device: z.string() }),
  usesDevice: true,
  destructive: true,
  errors: [...APP_ERRORS, 'APP_OPERATION_FAILED', 'CONFIRMATION_REQUIRED'],
  examples: [
    { command: 'macaron app clear com.example.app --yes', description: 'Reset an app between tests' },
  ],
  prompt: { package: pickApp },
  plan: async (context, input) => ({
    summary: `Clear the data of ${input.package} on ${(await context.device()).name}.`,
    effects: [
      'Deletes its files, settings and accounts permanently',
      'Resets its permissions',
      'Keeps the app installed',
    ],
  }),
  run: async (context, input) => {
    const device = await context.device();
    await device.apps.clear(input.package, { signal: context.signal });
    return { package: input.package, device: device.id };
  },
  render: ({ terminal }, result) => terminal.success(`Cleared the data of ${result.package}`),
});

export const appPermissions = defineCommand({
  path: ['app', 'permissions'],
  summary: 'List the permissions of an app.',
  input: z.object({ package: packageField }),
  positionals: ['package'],
  output: z.object({ package: z.string(), permissions: z.array(appPermissionSchema) }),
  usesDevice: true,
  errors: APP_ERRORS,
  examples: [{ command: 'macaron app permissions com.example.app', description: 'See what is granted' }],
  prompt: { package: pickApp },
  run: async (context, input) => ({
    package: input.package,
    permissions: await (await context.device()).apps.permissions(input.package, { signal: context.signal }),
  }),
  render: ({ terminal }, { permissions }) => {
    if (permissions.length === 0) terminal.line('It asks for no permissions.');
    else {
      terminal.table(
        ['PERMISSION', 'GRANTED', 'CHANGEABLE'],
        permissions.map((entry) => [
          entry.name,
          entry.granted ? terminal.style('green', 'yes') : 'no',
          entry.runtime ? 'yes' : 'no',
        ]),
      );
    }
  },
});

const permissionChange = (action: 'grant' | 'revoke') =>
  defineCommand({
    path: ['app', action],
    summary:
      action === 'grant'
        ? 'Grant a runtime permission to an app.'
        : 'Take a runtime permission away from an app.',
    description: action === 'revoke' ? 'Android stops the app if it is running.' : undefined,
    input: z.object({ package: packageField, permission: permissionField }),
    positionals: ['package', 'permission'],
    output: z.object({ package: z.string(), permission: z.string(), device: z.string() }),
    usesDevice: true,
    errors: [...APP_ERRORS, 'APP_OPERATION_FAILED'],
    examples: [
      {
        command: `macaron app ${action} com.example.app camera`,
        description: `${action === 'grant' ? 'Allow' : 'Deny'} camera access`,
      },
    ],
    prompt: {
      package: pickApp,
      permission: async (context, input) => {
        const all = await (await context.device()).apps.permissions(String(input.package), {
          signal: context.signal,
        });
        const candidates = all.filter((entry) => entry.runtime && entry.granted === (action === 'revoke'));
        if (candidates.length === 0) return undefined;
        return context.prompts?.select(
          'Which permission?',
          candidates.map(({ name }) => ({ value: name, label: name })),
        );
      },
    },
    plan: async (context, input) => ({
      summary: `${action === 'grant' ? 'Grant' : 'Revoke'} ${input.permission} for ${input.package} on ${(await context.device()).name}.`,
      effects: [],
    }),
    run: async (context, input) => {
      const device = await context.device();
      const permission = await device.apps[action](input.package, input.permission, {
        signal: context.signal,
      });
      return { package: input.package, permission, device: device.id };
    },
    render: ({ terminal }, result) =>
      terminal.success(`${action === 'grant' ? 'Granted' : 'Revoked'} ${result.permission}`),
  });

export const appGrant = permissionChange('grant');
export const appRevoke = permissionChange('revoke');

export const appExtract = defineCommand({
  path: ['app', 'extract'],
  summary: 'Copy the APK of an installed app to this computer.',
  input: z.object({
    package: packageField,
    output: z.string().default('.').describe('Directory to write to.').meta({ placeholder: 'directory' }),
  }),
  positionals: ['package'],
  output: z.object({ package: z.string(), files: z.array(z.string()) }),
  usesDevice: true,
  errors: APP_ERRORS,
  examples: [
    { command: 'macaron app extract com.example.app --output ./apks', description: 'Save the installed APK' },
  ],
  prompt: { package: pickApp },
  plan: async (context, input) => ({
    summary: `Copy the APK of ${input.package} from ${(await context.device()).name} to ${input.output}.`,
    effects: ['Replaces files of the same name'],
  }),
  run: async (context, input) => ({
    package: input.package,
    files: await (await context.device()).apps.extract(input.package, input.output, {
      signal: context.signal,
    }),
  }),
  render: ({ terminal }, { files }) => {
    for (const file of files) terminal.success(`Saved ${file}`);
  },
});
