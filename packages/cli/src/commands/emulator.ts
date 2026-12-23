import {
  deviceProfileSchema,
  deviceSchema,
  type EmulatorSummary,
  emulatorSchema,
  MacaronError,
  snapshotSchema,
} from '@sugarcoat.sh/macaron-core';
import { z } from 'zod';
import { type CommandContext, defineCommand } from '../define.ts';
import { sdkInstall } from './environment.ts';
import { dateText, sizeText, suggestEmulators } from './shared.ts';

const nameField = z.string().min(1).describe('Emulator name.').meta({ placeholder: 'name' });

const START_ERRORS = [
  'SDK_NOT_FOUND',
  'TOOL_NOT_FOUND',
  'EMULATOR_NOT_FOUND',
  'SYSTEM_IMAGE_NOT_FOUND',
  'EMULATOR_START_FAILED',
  'EMULATOR_BOOT_TIMEOUT',
  'SNAPSHOT_NOT_FOUND',
  'SNAPSHOT_FAILED',
  'MISSING_ARGUMENT',
] as const;

const hardwareOptions = {
  ram: z.number().int().min(512).optional().describe('Memory in MB.').meta({ placeholder: 'mb' }),
  cores: z.number().int().min(1).optional().describe('CPU cores.'),
  storage: z
    .number()
    .int()
    .min(2048)
    .optional()
    .describe('Internal storage in MB.')
    .meta({ placeholder: 'mb' }),
  resolution: z
    .string()
    .regex(/^\d+x\d+$/, 'Use WIDTHxHEIGHT, such as 1080x2400')
    .optional()
    .describe('Screen size in pixels.')
    .meta({ placeholder: 'WxH' }),
  density: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Screen density in dpi.')
    .meta({ placeholder: 'dpi' }),
};

interface HardwareInput {
  ram?: number;
  cores?: number;
  storage?: number;
  resolution?: string;
  density?: number;
}

function hardwareOf(input: HardwareInput) {
  const [width, height] = (input.resolution ?? '').split('x').map(Number);
  return {
    ramMb: input.ram,
    cpuCores: input.cores,
    storageMb: input.storage,
    screen: width && height ? { width, height } : undefined,
    density: input.density,
  };
}

/** Offers a few sensible values for each part of the hardware, with the present one first. */
async function askHardware(
  context: CommandContext,
  current: { ram: string; cores: string; storage: string; resolution: string; density: string },
): Promise<HardwareInput> {
  const { prompts } = context;
  if (!prompts) return {};
  const pick = async (message: string, keep: string, values: Record<string, string>) => {
    const answer = await prompts.select(message, [
      { value: 'keep', label: keep },
      ...Object.entries(values).map(([value, label]) => ({ value, label })),
    ]);
    return answer === 'keep' ? undefined : answer;
  };
  const number = (text: string | undefined) => (text === undefined ? undefined : Number(text));
  return {
    ram: number(
      await pick('Memory', current.ram, { 2048: '2 GB', 3072: '3 GB', 4096: '4 GB', 8192: '8 GB' }),
    ),
    cores: number(await pick('CPU cores', current.cores, { 2: '2', 4: '4', 6: '6', 8: '8' })),
    storage: number(
      await pick('Storage', current.storage, {
        8192: '8 GB',
        16384: '16 GB',
        32768: '32 GB',
        65536: '64 GB',
      }),
    ),
    resolution: await pick('Resolution', current.resolution, {
      '720x1280': '720x1280',
      '1080x1920': '1080x1920',
      '1080x2400': '1080x2400',
      '1440x3120': '1440x3120',
    }),
    density: number(
      await pick('Density', current.density, {
        320: '320 dpi',
        420: '420 dpi',
        480: '480 dpi',
        560: '560 dpi',
      }),
    ),
  };
}

const startOptions = {
  wait: z.boolean().default(false).describe('Return once Android is ready for use, not just launched.'),
  headless: z.boolean().optional().describe('Run without a window. Default when there is no display.'),
  snapshot: z
    .string()
    .optional()
    .describe('Boot from this snapshot. See "macaron emulator snapshot list".')
    .meta({ placeholder: 'name' }),
  coldBoot: z.boolean().default(false).describe('Ignore saved state and boot from scratch.'),
  acceleration: z
    .enum(['auto', 'off'])
    .default('auto')
    .describe('"off" uses software emulation, which needs no virtualisation but is very slow.'),
};

async function pickEmulator(
  context: CommandContext,
  filter: (emulator: EmulatorSummary) => boolean,
  message: string,
) {
  const emulators = (await context.macaron.emulators.list({ signal: context.signal })).filter(filter);
  if (emulators.length === 0) return undefined;
  return context.prompts?.select(
    message,
    emulators.map((emulator) => ({
      value: emulator.name,
      label: emulator.name,
      hint: [`API ${emulator.apiLevel ?? '?'}`, emulator.running ? 'running' : ''].filter(Boolean).join(', '),
    })),
  );
}

/** The one running emulator, if a name was not given and there is no doubt which is meant. */
async function runningEmulator(context: CommandContext, name: string | undefined): Promise<string> {
  if (name !== undefined) return name;
  const running = (await context.macaron.emulators.list({ signal: context.signal })).filter(
    (entry) => entry.running,
  );
  const [only] = running;
  if (!only) throw new MacaronError('EMULATOR_NOT_RUNNING', 'No emulator is running.');
  if (running.length === 1) return only.name;
  throw new MacaronError('MISSING_ARGUMENT', 'Several emulators are running.', {
    suggestion: `Name one of: ${running.map((entry) => entry.name).join(', ')}.`,
    details: { emulators: running.map((entry) => entry.name) },
  });
}

export const emulatorList = defineCommand({
  path: ['emulator', 'list'],
  aliases: ['emulators'],
  summary: 'List emulators.',
  input: z.object({}),
  output: z.object({ emulators: z.array(emulatorSchema) }),
  examples: [
    { command: 'macaron emulator list', description: 'Show every emulator and whether it is running' },
  ],
  run: async ({ macaron, signal }) => ({ emulators: await macaron.emulators.list({ signal }) }),
  render: ({ terminal }, { emulators }) => {
    if (emulators.length === 0) {
      terminal.line('There are no emulators.');
      terminal.note('Create one with "macaron emulator create".');
      return;
    }
    terminal.table(
      ['NAME', 'STATUS', 'API', 'PROFILE', 'SYSTEM IMAGE'],
      emulators.map((emulator) => [
        emulator.name,
        emulator.running ? terminal.style('green', `running (${emulator.deviceId})`) : 'stopped',
        String(emulator.apiLevel ?? '?'),
        emulator.profile ?? '',
        `${emulator.systemImage ?? ''}${emulator.systemImageInstalled ? '' : terminal.style('red', ' (missing)')}`,
      ]),
    );
  },
});

export const emulatorInfo = defineCommand({
  path: ['emulator', 'info'],
  summary: 'Show the configuration of an emulator.',
  input: z.object({ name: nameField }),
  positionals: ['name'],
  output: z.object({ emulator: emulatorSchema }),
  errors: ['EMULATOR_NOT_FOUND'],
  examples: [
    { command: 'macaron emulator info pixel-9', description: 'Show memory, screen and system image' },
  ],
  prompt: { name: (context) => pickEmulator(context, () => true, 'Which emulator?') },
  run: async ({ macaron, signal }, { name }) => ({ emulator: await macaron.emulators.get(name, { signal }) }),
  render: ({ terminal }, { emulator }) =>
    terminal.fields([
      ['name', emulator.name],
      ['status', emulator.running ? `running (${emulator.deviceId})` : 'stopped'],
      ['api level', emulator.apiLevel],
      ['services', emulator.services],
      ['profile', emulator.profile],
      [
        'screen',
        emulator.screen &&
          `${emulator.screen.width}x${emulator.screen.height}, ${emulator.screen.density ?? '?'} dpi`,
      ],
      ['memory', emulator.ramMb && `${emulator.ramMb} MB`],
      ['cpu cores', emulator.cpuCores],
      ['storage', emulator.storageMb && `${emulator.storageMb} MB`],
      ['system image', `${emulator.systemImage}${emulator.systemImageInstalled ? '' : ' (missing)'}`],
      ['path', emulator.path],
    ]),
});

export const emulatorProfiles = defineCommand({
  path: ['emulator', 'profiles'],
  summary: 'List device profiles for new emulators.',
  input: z.object({}),
  output: z.object({ profiles: z.array(deviceProfileSchema) }),
  errors: ['SDK_NOT_FOUND', 'TOOL_NOT_FOUND', 'JAVA_NOT_FOUND'],
  examples: [{ command: 'macaron emulator profiles', description: 'List phones, tablets, TVs and watches' }],
  run: async ({ macaron, signal }) => ({ profiles: await macaron.emulators.profiles({ signal }) }),
  render: ({ terminal }, { profiles }) =>
    terminal.table(
      ['PROFILE', 'NAME', 'TYPE'],
      profiles.map((profile) => [profile.id, profile.name, profile.tag ?? '']),
    ),
});

export const emulatorCreate = defineCommand({
  path: ['emulator', 'create'],
  summary: 'Create an emulator.',
  description:
    'Picks the newest installed system image that matches this computer unless told otherwise. ' +
    'Run it without arguments to be guided through the choices.',
  input: z.object({
    name: nameField,
    api: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Android API level. Needs an installed system image.'),
    image: z
      .string()
      .optional()
      .describe('System image package, such as "system-images;android-36;google_apis;x86_64".')
      .meta({ placeholder: 'package' }),
    profile: z
      .string()
      .optional()
      .describe('Device profile, medium_phone if not configured. See "macaron emulator profiles".')
      .meta({ placeholder: 'id' }),
    ...hardwareOptions,
  }),
  positionals: ['name'],
  output: z.object({ emulator: emulatorSchema }),
  errors: [
    'SDK_NOT_FOUND',
    'TOOL_NOT_FOUND',
    'JAVA_NOT_FOUND',
    'SYSTEM_IMAGE_NOT_FOUND',
    'EMULATOR_EXISTS',
    'EMULATOR_CREATE_FAILED',
  ],
  examples: [
    { command: 'macaron emulator create', description: 'Be guided through the choices' },
    {
      command: 'macaron emulator create pixel-9 --profile pixel_9 --api 36',
      description: 'Create a Pixel 9 with Android 16',
    },
    {
      command: 'macaron emulator create ci --ram 4096 --cores 4 --non-interactive',
      description: 'Create one in CI',
    },
  ],
  prompt: {
    name: async ({ macaron, prompts, signal }) => {
      const taken = new Set(
        (await macaron.emulators.list({ signal })).map((emulator) => emulator.name.toLowerCase()),
      );
      return prompts?.text('Name', {
        placeholder: 'pixel-9',
        check: (name) =>
          taken.has(name.toLowerCase()) ? 'There already is an emulator with this name.' : undefined,
      });
    },
    image: async (context, input) => {
      if (input.api !== undefined || (await context.macaron.config.get('emulator.apiLevel')))
        return undefined;
      const images = await context.macaron.emulators.systemImages();
      if (images.length === 0) {
        const abi = process.arch === 'arm64' ? 'arm64-v8a' : 'x86_64';
        const image = `system-images;android-36;google_apis;${abi}`;
        if (!(await context.prompts?.confirm(`No system image is installed. Download ${image}?`, true)))
          return undefined;
        await context.invoke(sdkInstall, { packages: [image] });
        context.terminal.endProgress();
        return image;
      }
      return context.prompts?.select(
        'Android version',
        images.map((image) => ({
          value: image.path,
          label: image.path.split(';').slice(1, 3).join(' '),
          hint: image.description ?? '',
        })),
      );
    },
    profile: async (context) => {
      if (await context.macaron.config.get('emulator.profile')) return undefined;
      const profiles = (await context.macaron.emulators.profiles({ signal: context.signal })).filter(
        (profile) => !profile.tag,
      );
      // The default goes first, so that it is what Enter selects.
      profiles.sort((a, b) => Number(b.id === 'medium_phone') - Number(a.id === 'medium_phone'));
      return context.prompts?.select(
        'Device profile',
        profiles.map((profile) => ({ value: profile.id, label: profile.name, hint: profile.id })),
      );
    },
  },
  refine: async (context, input) => {
    if (Object.keys(hardwareOptions).some((name) => input[name] !== undefined)) return {};
    if (!(await context.prompts?.confirm('Change memory, storage or screen?'))) return {};
    const standard = 'As in the device profile';
    return askHardware(context, {
      ram: standard,
      cores: standard,
      storage: standard,
      resolution: standard,
      density: standard,
    });
  },
  plan: async ({ macaron, signal }, input) => {
    const { systemImage, profile } = await macaron.emulators.planCreate(input.name, {
      systemImage: input.image,
      apiLevel: input.api,
      profile: input.profile,
      signal,
    });
    return {
      summary: `Create the emulator ${input.name}.`,
      effects: [`System image: ${systemImage}`, `Device profile: ${profile}`],
    };
  },
  run: async ({ macaron, signal, onProgress }, input) => {
    return {
      emulator: await macaron.emulators.create(input.name, {
        systemImage: input.image,
        apiLevel: input.api,
        profile: input.profile,
        ...hardwareOf(input),
        signal,
        onProgress,
      }),
    };
  },
  render: ({ terminal }, { emulator }) => {
    terminal.success(`Created ${emulator.name} (API ${emulator.apiLevel})`);
    terminal.note(`Start it with "macaron emulator start ${emulator.name}".`);
  },
});

/** Resolves which emulator to start when none was named. */
async function nameToStart(context: CommandContext, given: string | undefined): Promise<string> {
  if (given !== undefined) return given;
  const { macaron, signal } = context;
  const configured = (await macaron.config.get('emulator.default'))?.value;
  if (configured !== undefined) return configured;
  const emulators = await macaron.emulators.list({ signal });
  if (context.prompts) {
    if (emulators.length > 0) {
      const picked = await pickEmulator(context, () => true, 'Which emulator?');
      if (picked !== undefined) return picked;
    }
    if (await context.prompts.confirm('There are no emulators yet. Create one?', true)) {
      return (await context.invoke(emulatorCreate, {})).emulator.name;
    }
    throw new MacaronError('OPERATION_CANCELLED', 'Cancelled.');
  }
  throw new MacaronError('MISSING_ARGUMENT', 'Missing <name>.', {
    suggestion:
      emulators.length === 0
        ? 'There are no emulators yet. Create one with "macaron emulator create <name>".'
        : `Name one of: ${emulators.map((entry) => entry.name).join(', ')}. Or set a default with "macaron config set emulator.default <name>".`,
    details: { missing: ['name'], emulators: emulators.map((entry) => entry.name) },
  });
}

export const emulatorStart = defineCommand({
  path: ['emulator', 'start'],
  summary: 'Start an emulator.',
  description:
    'The emulator keeps running in the background after this command ends. If it is already running, it is reused. ' +
    'Cancelling with Ctrl-C while it boots stops it again. A boot timeout leaves it running. ' +
    '--timeout sets the boot timeout, which is 5 minutes by default.',
  input: z.object({
    name: nameField
      .optional()
      .describe('Emulator name. Defaults to emulator.default from the configuration.'),
    ...startOptions,
  }),
  positionals: ['name'],
  output: z.object({ device: deviceSchema }),
  handlesTimeout: true,
  errors: START_ERRORS,
  examples: [
    { command: 'macaron emulator start', description: 'Pick from a list' },
    { command: 'macaron emulator start pixel-9 --wait', description: 'Return once it is ready for use' },
    {
      command: 'macaron emulator start pixel-9 --wait --headless --timeout 10m --json',
      description: 'Start it in CI',
    },
  ],
  suggest: { name: suggestEmulators(false) },
  plan: async (context, { name }) => {
    const emulator = await context.macaron.emulators.get(await nameToStart(context, name), {
      signal: context.signal,
    });
    return {
      summary: emulator.running ? `${emulator.name} is already running.` : `Start ${emulator.name}.`,
      effects: [],
    };
  },
  run: async (context, { name, ...options }) => {
    const { macaron, signal, onProgress } = context;
    const target = await nameToStart(context, name);
    const device = await macaron.emulators.start(target, {
      ...options,
      timeout: context.options.timeout,
      signal,
      onProgress,
    });
    return { device: device.summary };
  },
  render: ({ terminal }, { device }) => {
    if (device.status === 'ready') terminal.success(`${device.name} is ready (${device.id})`);
    else {
      terminal.success(`${device.name} is starting (${device.id})`);
      terminal.note(`Wait for it with "macaron device wait --device ${device.id}".`);
    }
  },
});

export const emulatorStop = defineCommand({
  path: ['emulator', 'stop'],
  summary: 'Shut down an emulator.',
  description: 'Only the emulator named is stopped. The name can be left out if just one is running.',
  input: z.object({ name: nameField.optional() }),
  positionals: ['name'],
  output: z.object({ emulator: emulatorSchema }),
  errors: ['EMULATOR_NOT_FOUND', 'EMULATOR_NOT_RUNNING', 'EMULATOR_STOP_FAILED', 'MISSING_ARGUMENT'],
  examples: [{ command: 'macaron emulator stop pixel-9', description: 'Shut it down' }],
  prompt: {
    name: async (context) => {
      const running = (await context.macaron.emulators.list({ signal: context.signal })).filter(
        (entry) => entry.running,
      );
      return running.length > 1
        ? pickEmulator(context, (entry) => entry.running, 'Which emulator?')
        : undefined;
    },
  },
  suggest: { name: suggestEmulators(true) },
  plan: async (context, { name }) => ({
    summary: `Shut down ${await runningEmulator(context, name)}.`,
    effects: ['Running apps are closed'],
  }),
  run: async (context, { name }) => ({
    emulator: await context.macaron.emulators.stop(await runningEmulator(context, name), {
      signal: context.signal,
      onProgress: context.onProgress,
    }),
  }),
  render: ({ terminal }, { emulator }) => terminal.success(`Stopped ${emulator.name}`),
});

export const emulatorRestart = defineCommand({
  path: ['emulator', 'restart'],
  summary: 'Shut down an emulator and start it again.',
  input: z.object({ name: nameField.optional(), ...startOptions }),
  positionals: ['name'],
  output: z.object({ device: deviceSchema }),
  handlesTimeout: true,
  errors: [...START_ERRORS, 'EMULATOR_NOT_RUNNING', 'EMULATOR_STOP_FAILED'],
  examples: [
    { command: 'macaron emulator restart pixel-9 --cold-boot --wait', description: 'Boot from scratch' },
  ],
  suggest: { name: suggestEmulators(true) },
  plan: async (context, { name }) => ({
    summary: `Restart ${await runningEmulator(context, name)}.`,
    effects: ['Running apps are closed'],
  }),
  run: async (context, { name, ...options }) => {
    const { signal, onProgress } = context;
    const target = await runningEmulator(context, name);
    const device = await context.macaron.emulators.restart(target, {
      ...options,
      timeout: context.options.timeout,
      signal,
      onProgress,
    });
    return { device: device.summary };
  },
  render: ({ terminal }, { device }) =>
    terminal.success(
      `${device.name} ${device.status === 'ready' ? 'is ready' : 'is starting'} (${device.id})`,
    ),
});

export const emulatorDelete = defineCommand({
  path: ['emulator', 'delete'],
  summary: 'Delete an emulator and everything on it.',
  input: z.object({ name: nameField }),
  positionals: ['name'],
  output: z.object({ emulator: emulatorSchema }),
  destructive: true,
  errors: ['EMULATOR_NOT_FOUND', 'EMULATOR_RUNNING', 'CONFIRMATION_REQUIRED'],
  examples: [
    { command: 'macaron emulator delete old-phone --yes', description: 'Delete without being asked' },
  ],
  prompt: {
    name: (context) => pickEmulator(context, (entry) => !entry.running, 'Which emulator should be deleted?'),
  },
  plan: async ({ macaron, signal }, { name }) => {
    const emulator = await macaron.emulators.get(name, { signal });
    return {
      summary: `Delete the emulator ${emulator.name}.`,
      effects: [
        'Deletes its apps, data and snapshots permanently',
        `Removes ${emulator.path}`,
        'Keeps the system image',
      ],
    };
  },
  run: async ({ macaron, signal }, { name }) => ({
    emulator: await macaron.emulators.delete(name, { signal }),
  }),
  render: ({ terminal }, { emulator }) => terminal.success(`Deleted ${emulator.name}`),
});

const emulatorNamed = {
  name: (context: CommandContext) => pickEmulator(context, () => true, 'Which emulator?'),
};

export const emulatorConfigure = defineCommand({
  path: ['emulator', 'configure'],
  summary: 'Change the hardware of an emulator.',
  description:
    'Apps and data stay. The emulator has to be stopped, and boots from scratch the next time. Storage can grow, but not shrink.',
  input: z.object({ name: nameField, ...hardwareOptions }),
  positionals: ['name'],
  output: z.object({ emulator: emulatorSchema }),
  errors: ['EMULATOR_NOT_FOUND', 'EMULATOR_RUNNING', 'MISSING_ARGUMENT', 'INVALID_ARGUMENT'],
  examples: [
    { command: 'macaron emulator configure pixel-9', description: 'Choose from common values' },
    {
      command: 'macaron emulator configure pixel-9 --ram 4096 --cores 4',
      description: 'Set values directly',
    },
  ],
  prompt: { name: (context) => pickEmulator(context, (entry) => !entry.running, 'Which emulator?') },
  refine: async (context, input) => {
    if (Object.keys(hardwareOptions).some((name) => input[name] !== undefined)) return {};
    const emulator = await context.macaron.emulators.get(String(input.name), { signal: context.signal });
    const { screen } = emulator;
    return askHardware(context, {
      ram: `Keep ${emulator.ramMb ?? '?'} MB`,
      cores: `Keep ${emulator.cpuCores ?? '?'}`,
      storage: `Keep ${emulator.storageMb ?? '?'} MB`,
      resolution: `Keep ${screen ? `${screen.width}x${screen.height}` : '?'}`,
      density: `Keep ${screen?.density ?? '?'} dpi`,
    });
  },
  plan: async (_, { name, ...hardware }) => ({
    summary: `Change ${name}.`,
    effects: Object.entries(hardware)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `Sets ${key} to ${value}`),
  }),
  run: async ({ macaron, signal }, { name, ...hardware }) => {
    if (Object.values(hardware).every((value) => value === undefined)) {
      throw new MacaronError('MISSING_ARGUMENT', 'Nothing to change was given.', {
        suggestion: 'Pass at least one of --ram, --cores, --storage, --resolution and --density.',
      });
    }
    return { emulator: await macaron.emulators.configure(name, hardwareOf(hardware), { signal }) };
  },
  render: ({ terminal }, { emulator }) => {
    const { screen } = emulator;
    terminal.success(`Changed ${emulator.name}`);
    terminal.fields([
      ['memory', emulator.ramMb && `${emulator.ramMb} MB`],
      ['cpu cores', emulator.cpuCores],
      ['storage', emulator.storageMb && `${emulator.storageMb} MB`],
      ['screen', screen && `${screen.width}x${screen.height}, ${screen.density ?? '?'} dpi`],
    ]);
  },
});

export const emulatorClone = defineCommand({
  path: ['emulator', 'clone'],
  summary: 'Create an emulator with the configuration of another.',
  description: 'Copies the hardware and system image. Apps, data and snapshots are not copied.',
  input: z.object({
    name: nameField,
    newName: z.string().min(1).describe('Name of the new emulator.').meta({ placeholder: 'new-name' }),
  }),
  positionals: ['name', 'newName'],
  output: z.object({ emulator: emulatorSchema }),
  errors: ['EMULATOR_NOT_FOUND', 'EMULATOR_EXISTS', 'INVALID_ARGUMENT'],
  examples: [
    { command: 'macaron emulator clone pixel-9 pixel-9-b', description: 'Make a second one like it' },
  ],
  prompt: {
    ...emulatorNamed,
    newName: async ({ prompts }) => prompts?.text('Name of the new emulator'),
  },
  plan: async ({ macaron, signal }, { name, newName }) => {
    const emulator = await macaron.emulators.get(name, { signal });
    return {
      summary: `Create ${newName} with the configuration of ${emulator.name}.`,
      effects: ['Does not copy apps, data or snapshots'],
    };
  },
  run: async ({ macaron, signal }, { name, newName }) => ({
    emulator: await macaron.emulators.clone(name, newName, { signal }),
  }),
  render: ({ terminal }, { emulator }) => terminal.success(`Created ${emulator.name}`),
});

export const emulatorReset = defineCommand({
  path: ['emulator', 'reset'],
  summary: 'Delete the apps, data and snapshots of an emulator.',
  description: 'It then starts as if it had just been created. Its configuration stays.',
  input: z.object({ name: nameField }),
  positionals: ['name'],
  output: z.object({ emulator: emulatorSchema }),
  destructive: true,
  errors: ['EMULATOR_NOT_FOUND', 'EMULATOR_RUNNING', 'CONFIRMATION_REQUIRED'],
  examples: [{ command: 'macaron emulator reset pixel-9', description: 'Start over with a clean device' }],
  prompt: {
    name: (context) => pickEmulator(context, (entry) => !entry.running, 'Which emulator should be reset?'),
  },
  plan: async ({ macaron, signal }, { name }) => {
    const emulator = await macaron.emulators.get(name, { signal });
    const snapshots = await macaron.emulators.snapshots(emulator.name, { signal });
    return {
      summary: `Reset the emulator ${emulator.name}.`,
      effects: [
        'Deletes its apps and data permanently',
        ...(snapshots.length > 0
          ? [`Deletes its snapshots: ${snapshots.map((entry) => entry.name).join(', ')}`]
          : []),
      ],
    };
  },
  run: async ({ macaron, signal }, { name }) => ({
    emulator: await macaron.emulators.reset(name, { signal }),
  }),
  render: ({ terminal }, { emulator }) => terminal.success(`Reset ${emulator.name}`),
});

const snapshotField = z.string().min(1).describe('Snapshot name.').meta({ placeholder: 'snapshot' });

const pickSnapshot = async (context: CommandContext, input: Record<string, unknown>) => {
  if (typeof input.name !== 'string') return undefined;
  const snapshots = await context.macaron.emulators.snapshots(input.name, { signal: context.signal });
  if (snapshots.length === 0) return undefined;
  return context.prompts?.select(
    'Which snapshot?',
    snapshots.map((entry) => ({ value: entry.name, label: entry.name, hint: dateText(entry.createdAt) })),
  );
};

const SNAPSHOT_ERRORS = [
  'EMULATOR_NOT_FOUND',
  'EMULATOR_NOT_RUNNING',
  'SNAPSHOT_FAILED',
  'INVALID_ARGUMENT',
] as const;

export const snapshotList = defineCommand({
  path: ['emulator', 'snapshot', 'list'],
  summary: 'List the snapshots of an emulator.',
  description: 'default_boot is the state that emulators save when they stop, to start faster the next time.',
  input: z.object({ name: nameField }),
  positionals: ['name'],
  output: z.object({ snapshots: z.array(snapshotSchema) }),
  errors: ['EMULATOR_NOT_FOUND'],
  examples: [{ command: 'macaron emulator snapshot list pixel-9', description: 'Show saved states' }],
  prompt: emulatorNamed,
  run: async ({ macaron, signal }, { name }) => ({
    snapshots: await macaron.emulators.snapshots(name, { signal }),
  }),
  render: ({ terminal }, { snapshots }) => {
    if (snapshots.length === 0) terminal.line('There are no snapshots.');
    else {
      terminal.table(
        ['SNAPSHOT', 'SAVED', 'SIZE'],
        snapshots.map((entry) => [entry.name, dateText(entry.createdAt), sizeText(entry.bytes)]),
      );
    }
  },
});

export const snapshotSave = defineCommand({
  path: ['emulator', 'snapshot', 'save'],
  summary: 'Save the state of a running emulator.',
  description: 'Includes memory, apps and data. A snapshot with the same name is replaced.',
  input: z.object({ name: nameField, snapshot: snapshotField }),
  positionals: ['name', 'snapshot'],
  output: z.object({ snapshot: snapshotSchema }),
  errors: SNAPSHOT_ERRORS,
  examples: [
    { command: 'macaron emulator snapshot save pixel-9 logged-in', description: 'Keep a prepared state' },
  ],
  prompt: {
    name: (context) => pickEmulator(context, (entry) => entry.running, 'Which emulator?'),
    snapshot: async ({ prompts }) => prompts?.text('Snapshot name'),
  },
  plan: async ({ macaron, signal }, { name, snapshot }) => {
    const existing = (await macaron.emulators.snapshots(name, { signal })).some(
      (entry) => entry.name === snapshot,
    );
    return {
      summary: `Save the state of ${name} as ${snapshot}.`,
      effects: existing ? ['Replaces the snapshot of that name'] : [],
    };
  },
  run: async ({ macaron, signal, onProgress }, { name, snapshot }) => ({
    snapshot: await macaron.emulators.saveSnapshot(name, snapshot, { signal, onProgress }),
  }),
  render: ({ terminal }, { snapshot }) =>
    terminal.success(`Saved ${snapshot.name} (${sizeText(snapshot.bytes)})`),
});

export const snapshotLoad = defineCommand({
  path: ['emulator', 'snapshot', 'load'],
  summary: 'Put a running emulator back into a saved state.',
  description:
    'Everything that happened on the emulator since then is lost. To boot a stopped emulator from a snapshot, use "macaron emulator start --snapshot".',
  input: z.object({ name: nameField, snapshot: snapshotField }),
  positionals: ['name', 'snapshot'],
  output: z.object({ device: deviceSchema }),
  destructive: true,
  errors: [...SNAPSHOT_ERRORS, 'SNAPSHOT_NOT_FOUND', 'EMULATOR_BOOT_TIMEOUT', 'CONFIRMATION_REQUIRED'],
  examples: [
    {
      command: 'macaron emulator snapshot load pixel-9 logged-in --yes',
      description: 'Return to a prepared state between tests',
    },
  ],
  prompt: {
    name: (context) => pickEmulator(context, (entry) => entry.running, 'Which emulator?'),
    snapshot: pickSnapshot,
  },
  plan: async (_, { name, snapshot }) => ({
    summary: `Return ${name} to the snapshot ${snapshot}.`,
    effects: ['Changes made on the emulator since then are lost'],
  }),
  run: async ({ macaron, signal, onProgress }, { name, snapshot }) => ({
    device: (await macaron.emulators.loadSnapshot(name, snapshot, { signal, onProgress })).summary,
  }),
  render: ({ terminal }, { device }) => terminal.success(`${device.name} is ready (${device.id})`),
});

export const snapshotDelete = defineCommand({
  path: ['emulator', 'snapshot', 'delete'],
  summary: 'Delete a snapshot of a running emulator.',
  input: z.object({ name: nameField, snapshot: snapshotField }),
  positionals: ['name', 'snapshot'],
  output: z.object({ snapshot: z.string() }),
  destructive: true,
  errors: [...SNAPSHOT_ERRORS, 'SNAPSHOT_NOT_FOUND', 'CONFIRMATION_REQUIRED'],
  examples: [
    { command: 'macaron emulator snapshot delete pixel-9 logged-in', description: 'Free the space it takes' },
  ],
  prompt: {
    name: (context) => pickEmulator(context, (entry) => entry.running, 'Which emulator?'),
    snapshot: pickSnapshot,
  },
  plan: async (_, { name, snapshot }) => ({
    summary: `Delete the snapshot ${snapshot} of ${name}.`,
    effects: ['It cannot be recovered'],
  }),
  run: async ({ macaron, signal, onProgress }, { name, snapshot }) => {
    await macaron.emulators.deleteSnapshot(name, snapshot, { signal, onProgress });
    return { snapshot };
  },
  render: ({ terminal }, { snapshot }) => terminal.success(`Deleted ${snapshot}`),
});
