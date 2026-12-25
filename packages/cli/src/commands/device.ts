import { deviceEventSchema, deviceInfoSchema, deviceSchema, MacaronError } from '@sugarcoat.sh/macaron-core';
import { z } from 'zod';
import { defineCommand } from '../define.ts';
import { androidText, DEVICE_ERRORS, pickConnectedDevice, sizeText, statusText } from './shared.ts';

const addressField = z
  .string()
  .min(1)
  .describe('Address as host:port, such as 192.168.1.20:37099.')
  .meta({ placeholder: 'address' });

export const deviceList = defineCommand({
  path: ['device', 'list'],
  aliases: ['devices'],
  summary: 'List connected devices and running emulators.',
  input: z.object({}),
  output: z.object({ devices: z.array(deviceSchema) }),
  errors: ['SDK_NOT_FOUND', 'TOOL_NOT_FOUND', 'ADB_SERVER_FAILED'],
  examples: [
    { command: 'macaron device list', description: 'Show everything that is connected' },
    { command: 'macaron device list --json', description: 'The same, for scripts' },
  ],
  run: async ({ macaron, signal }) => ({
    devices: (await macaron.devices.list({ signal })).map((device) => device.summary),
  }),
  render: ({ terminal }, { devices }) => {
    if (devices.length === 0) {
      terminal.line('No devices are connected.');
      terminal.note('Connect one with USB debugging enabled, or run "macaron emulator start".');
      return;
    }
    terminal.table(
      ['NAME', 'STATUS', 'ANDROID', 'CONNECTION', 'ID'],
      devices.map((device) => [
        device.name,
        statusText(terminal, device.status),
        androidText(device),
        device.connection,
        device.id,
      ]),
    );
  },
});

export const deviceInfo = defineCommand({
  path: ['device', 'info'],
  summary: 'Show details of a device, including battery and storage.',
  input: z.object({}),
  output: z.object({ device: deviceInfoSchema }),
  usesDevice: true,
  errors: DEVICE_ERRORS,
  examples: [
    { command: 'macaron device info', description: 'Describe the connected device' },
    { command: 'macaron device info --device pixel-9', description: 'Describe a specific one' },
  ],
  run: async (context) => ({ device: await (await context.device()).info({ signal: context.signal }) }),
  render: ({ terminal }, { device }) =>
    terminal.fields([
      ['name', device.name],
      ['id', device.id],
      ['status', statusText(terminal, device.status)],
      ['connection', device.connection],
      ['model', [device.manufacturer, device.model].filter(Boolean).join(' ')],
      ['android', androidText(device)],
      ['architecture', device.abis.join(', ')],
      [
        'screen',
        device.screen &&
          `${device.screen.width}x${device.screen.height}, ${device.screen.density ?? '?'} dpi`,
      ],
      ['battery', device.battery && `${device.battery.level}%${device.battery.charging ? ', charging' : ''}`],
      [
        'storage',
        device.storage &&
          `${sizeText(device.storage.availableBytes)} free of ${sizeText(device.storage.totalBytes)}`,
      ],
    ]),
});

export const deviceUse = defineCommand({
  path: ['device', 'use'],
  summary: 'Set the default device.',
  description:
    'Used whenever --device is not given. Saved in the user configuration. Undo it with "macaron config unset device".',
  input: z.object({
    target: z.string().min(1).describe('Alias, id, emulator name or model.').meta({ placeholder: 'device' }),
  }),
  positionals: ['target'],
  output: z.object({ device: deviceSchema, stored: z.string().describe('What was saved as the default.') }),
  errors: ['DEVICE_NOT_FOUND', 'MULTIPLE_DEVICES'],
  examples: [{ command: 'macaron device use pixel-9', description: 'Always use this device from now on' }],
  prompt: { target: (context) => pickConnectedDevice(context, 'Which device should be the default?') },
  plan: async ({ macaron, signal }, { target }) => ({
    summary: `Make ${(await macaron.devices.get(target, { signal })).name} the default device.`,
    effects: [`Sets device in ${macaron.config.userFile}`],
  }),
  run: async ({ macaron, signal }, { target }) => {
    const { device, stored } = await macaron.devices.use(target, { signal });
    return { device: device.summary, stored };
  },
  render: ({ terminal }, { stored }) => terminal.success(`${stored} is now the default device`),
});

export const deviceAlias = defineCommand({
  path: ['device', 'alias'],
  summary: 'Give a device a memorable name.',
  description:
    'The alias works wherever a device is expected. Emulators keep their alias even when their id changes.',
  input: z.object({
    alias: z.string().min(1).describe('Name to use from now on.'),
    target: z
      .string()
      .min(1)
      .optional()
      .describe('Device to name. Defaults to the one in use.')
      .meta({ placeholder: 'device' }),
    remove: z.boolean().default(false).describe('Remove the alias instead.'),
  }),
  positionals: ['alias', 'target'],
  output: z.object({ alias: z.string(), device: deviceSchema.nullable() }),
  usesDevice: true,
  errors: DEVICE_ERRORS,
  examples: [
    { command: 'macaron device alias work-phone R5CT10ABCDE', description: 'Name a device by its id' },
    { command: 'macaron device alias work-phone --remove', description: 'Forget the name' },
  ],
  prompt: { alias: async ({ prompts }) => prompts?.text('Alias', { placeholder: 'work-phone' }) },
  plan: async (context, { alias, target, remove }) => ({
    summary: remove
      ? `Remove the alias ${alias}.`
      : `Name ${target ?? (await context.device()).name} "${alias}".`,
    effects: [`Changes ${context.macaron.config.userFile}`],
  }),
  run: async (context, { alias, target, remove }) => {
    const { macaron, signal } = context;
    if (remove) {
      await macaron.devices.removeAlias(alias);
      return { alias, device: null };
    }
    const device = await macaron.devices.alias(alias, target ?? (await context.device()).id, { signal });
    return { alias, device: device.summary };
  },
  render: ({ terminal }, { alias, device }) =>
    terminal.success(device ? `${device.id} is now called ${alias}` : `Removed the alias ${alias}`),
});

export const deviceConnect = defineCommand({
  path: ['device', 'connect'],
  summary: 'Connect to a device over the network.',
  input: z.object({ address: addressField }),
  positionals: ['address'],
  output: z.object({ device: deviceSchema }),
  errors: ['DEVICE_CONNECTION_FAILED'],
  examples: [
    { command: 'macaron device connect 192.168.1.20:37099', description: 'Connect to a paired device' },
  ],
  prompt: {
    address: async ({ prompts }) =>
      prompts?.text('Address shown under Wireless debugging', { placeholder: '192.168.1.20:37099' }),
  },
  plan: async (_, { address }) => ({ summary: `Connect to ${address}.`, effects: [] }),
  run: async ({ macaron, signal }, { address }) => ({
    device: (await macaron.devices.connect(address, { signal })).summary,
  }),
  render: ({ terminal }, { device }) => terminal.success(`Connected to ${device.name} (${device.status})`),
});

export const deviceDisconnect = defineCommand({
  path: ['device', 'disconnect'],
  summary: 'Disconnect a device connected over the network.',
  input: z.object({ address: addressField }),
  positionals: ['address'],
  output: z.object({
    address: z.string(),
    reconnects: z
      .boolean()
      .describe(
        'ADB finds paired devices by itself, and will connect to this one again while Wireless debugging is on.',
      ),
  }),
  errors: ['DEVICE_NOT_FOUND'],
  examples: [
    { command: 'macaron device disconnect 192.168.1.20:37099', description: 'Close the connection' },
  ],
  plan: async (_, { address }) => ({ summary: `Disconnect ${address}.`, effects: [] }),
  run: async ({ macaron, signal }, { address }) => {
    const { reconnects } = await macaron.devices.disconnect(address, { signal });
    return { address, reconnects };
  },
  render: ({ terminal }, { address, reconnects }) => {
    terminal.success(`Disconnected ${address}`);
    if (reconnects)
      terminal.note(
        'It comes back by itself while Wireless debugging is on. To prevent that, forget this computer on the device, under "Paired devices".',
      );
  },
});

export const devicePair = defineCommand({
  path: ['device', 'pair'],
  summary: 'Pair with a device for wireless debugging.',
  description:
    'On the device, open Developer options > Wireless debugging > Pair device with pairing code. ' +
    'Connects to it as well if it can be found on the network. ' +
    'Scripts can provide the code in MACARON_PAIRING_CODE, which keeps it out of the shell history.',
  input: z.object({ address: addressField }),
  positionals: ['address'],
  output: z.object({
    address: z.string(),
    device: deviceSchema
      .nullable()
      .describe('Null if it was not found. Connect to it with its other address then.'),
  }),
  errors: ['DEVICE_CONNECTION_FAILED'],
  examples: [{ command: 'macaron device pair 192.168.1.20:41235', description: 'Pair, asking for the code' }],
  prompt: {
    address: async ({ prompts }) =>
      prompts?.text('Address shown next to the pairing code', { placeholder: '192.168.1.20:41235' }),
  },
  plan: async (_, { address }) => ({ summary: `Pair with ${address}.`, effects: [] }),
  run: async ({ macaron, signal, prompts, onProgress }, { address }) => {
    const code = process.env.MACARON_PAIRING_CODE ?? (await prompts?.secret('Pairing code'));
    if (!code) {
      throw new MacaronError('MISSING_ARGUMENT', 'The pairing code is missing.', {
        suggestion: 'Set MACARON_PAIRING_CODE.',
      });
    }
    const device = await macaron.devices.pair(address, code, { signal, onProgress });
    return { address, device: device?.summary ?? null };
  },
  render: ({ terminal }, { address, device }) => {
    if (device) return terminal.success(`Paired and connected to ${device.name}`);
    terminal.success(`Paired with ${address}`);
    terminal.note(
      'Now connect with "macaron device connect". The port differs from the one used for pairing.',
    );
  },
});

export const deviceReboot = defineCommand({
  path: ['device', 'reboot'],
  summary: 'Restart a device.',
  input: z.object({
    target: z.enum(['system', 'recovery', 'bootloader']).default('system').describe('What to start into.'),
    wait: z.boolean().default(false).describe('Return once the device is ready again.'),
  }),
  output: z.object({ device: deviceSchema }),
  usesDevice: true,
  handlesTimeout: true,
  errors: [...DEVICE_ERRORS, 'DEVICE_WAIT_TIMEOUT'],
  examples: [{ command: 'macaron device reboot --wait', description: 'Restart and wait until it is usable' }],
  plan: async (context, { target }) => ({
    summary: `Restart ${(await context.device()).name} (${target}).`,
    effects: ['Running apps are closed'],
  }),
  run: async (context, { target, wait }) => {
    const device = await context.device();
    await device.reboot({
      target,
      wait,
      timeout: context.options.timeout,
      signal: context.signal,
      onProgress: context.onProgress,
    });
    return { device: device.summary };
  },
  render: ({ terminal }, { device }) =>
    terminal.success(
      device.status === 'ready' ? `${device.name} is ready again` : `${device.name} is restarting`,
    ),
});

export const deviceShell = defineCommand({
  path: ['device', 'shell'],
  aliases: ['shell'],
  summary: 'Open a shell on a device, or run a command in it.',
  description:
    'Exits with the exit code of the command. With --json, the output is captured and returned instead.',
  input: z.object({
    command: z
      .array(z.string())
      .optional()
      .describe('Command to run. Opens an interactive shell when left out.'),
  }),
  positionals: ['command'],
  passThrough: true,
  output: z.object({ stdout: z.string() }),
  usesDevice: true,
  errors: [...DEVICE_ERRORS, 'TOOL_FAILED'],
  examples: [
    { command: 'macaron device shell', description: 'Open a shell' },
    { command: 'macaron device shell getprop ro.build.version.sdk', description: 'Run one command' },
    {
      command: 'macaron device shell --json -- "ls /sdcard | wc -l"',
      description: 'Capture the output of a pipeline',
    },
  ],
  attach: async (context, { command }) => {
    if (!command && !context.prompts) {
      throw new MacaronError('MISSING_ARGUMENT', 'An interactive shell needs a terminal.', {
        suggestion: 'Pass the command to run: macaron device shell -- <command>',
      });
    }
    return (await context.device()).attachShell(command, { signal: context.signal });
  },
  run: async (context, { command }) => {
    if (!command) {
      throw new MacaronError('MISSING_ARGUMENT', 'Missing <command>.', {
        suggestion: 'Pass the command to run after --.',
      });
    }
    return { stdout: await (await context.device()).shell(command.join(' '), { signal: context.signal }) };
  },
});

export const deviceWait = defineCommand({
  path: ['device', 'wait'],
  summary: 'Wait until a device is ready for use.',
  description:
    'Ready means that Android has booted and apps can be installed. The device does not have to be connected yet. ' +
    'Gives up after 5 minutes unless --timeout is set.',
  input: z.object({}),
  output: z.object({ device: deviceSchema }),
  usesDevice: true,
  handlesTimeout: true,
  errors: [...DEVICE_ERRORS, 'DEVICE_WAIT_TIMEOUT'],
  examples: [
    {
      command: 'macaron device wait --device emulator-5554 --timeout 10m',
      description: 'Wait for a slow emulator',
    },
  ],
  run: async (context) => {
    const { macaron, options, signal, onProgress } = context;
    const timeout = await macaron.devices.waitUntilConnected(options.device, {
      timeout: options.timeout,
      signal,
      onProgress,
    });
    const device = await context.device();
    await device.waitUntilReady({ timeout, signal, onProgress });
    return { device: device.summary };
  },
  render: ({ terminal }, { device }) => terminal.success(`${device.name} is ready`),
});

export const deviceWatch = defineCommand({
  path: ['device', 'watch'],
  summary: 'Report devices as they connect, change and disconnect.',
  description: 'Runs until cancelled, or for as long as --timeout says.',
  input: z.object({}),
  output: deviceEventSchema,
  event: deviceEventSchema,
  errors: ['SDK_NOT_FOUND', 'TOOL_NOT_FOUND', 'ADB_SERVER_FAILED'],
  examples: [{ command: 'macaron device watch --json', description: 'Stream events as JSON lines' }],
  stream: ({ macaron, signal }) => macaron.devices.watch({ signal }),
  renderEvent: ({ terminal }, { type, device }) =>
    terminal.line(
      `${type.padEnd(12)}  ${device.name} (${device.id})  ${statusText(terminal, device.status)}`,
    ),
});
