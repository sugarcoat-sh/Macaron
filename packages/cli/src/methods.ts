import { randomUUID } from 'node:crypto';
import { MacaronError, type Touchscreen } from '@sugarcoat.sh/macaron-core';
import { z } from 'zod';
import * as app from './commands/app.ts';
import * as debug from './commands/debug.ts';
import * as device from './commands/device.ts';
import * as emulator from './commands/emulator.ts';
import * as environment from './commands/environment.ts';
import * as file from './commands/files.ts';
import * as network from './commands/network.ts';
import * as project from './commands/project.ts';
import { DEVICE_ERRORS } from './commands/shared.ts';
import * as signing from './commands/signing.ts';
import * as ui from './commands/ui.ts';
import { defineCommand, type Erased } from './define.ts';

/** Not a command, as a terminal has no use for the image itself. */
const screenImage = defineCommand({
  path: ['screen', 'image'],
  summary: 'Take a screenshot and return it.',
  input: z.object({}),
  output: z.object({
    data: z.string().describe('PNG, as base64.'),
    width: z.number(),
    height: z.number(),
    device: z.string(),
  }),
  usesDevice: true,
  errors: [...DEVICE_ERRORS, 'SCREEN_CAPTURE_FAILED'],
  examples: [{ command: 'macaron screen capture', description: 'The same for the command line' }],
  run: async (context) => {
    const { id, screen } = await context.device();
    const { data, width, height } = await screen.screenshot({ signal: context.signal });
    return { data: data.toString('base64'), width, height, device: id };
  },
});

const screenEventSchema = z.object({
  type: z.enum(['screen', 'picture']),
  screen: z
    .object({
      on: z.boolean().describe('Nothing is sent while it is off.'),
      width: z.number().describe('In the pixels that taps use.'),
      height: z.number(),
    })
    .optional()
    .describe('Set when type is screen. Comes first, and whenever it changes.'),
  picture: z
    .object({
      data: z.string().describe('H.264 in Annex B format, as base64.'),
      key: z.boolean().describe('Can be shown without the ones before it.'),
      codec: z.string().nullable().describe('Such as avc1.42c02a. Set for key pictures.'),
    })
    .optional()
    .describe('Set when type is picture.'),
});

const screenStream = defineCommand({
  path: ['screen', 'stream'],
  summary: 'Show the screen live, as video.',
  input: z.object({
    size: z.number().int().min(100).optional().describe('Pixels along the shorter side. Default: 720.'),
  }),
  output: screenEventSchema,
  event: screenEventSchema,
  usesDevice: true,
  errors: [...DEVICE_ERRORS, 'SCREEN_CAPTURE_FAILED'],
  examples: [{ command: 'macaron screen mirror', description: 'The same for the command line' }],
  stream: async function* (context, { size }) {
    const { screen } = await context.device();
    for await (const event of screen.stream({ size, signal: context.signal })) {
      if (event.type === 'screen') {
        const { on, width, height } = event;
        yield { type: 'screen' as const, screen: { on, width, height } };
      } else {
        const { data, key, codec } = event;
        yield { type: 'picture' as const, picture: { data: data.toString('base64'), key, codec } };
      }
    }
  },
});

/** Those that are open, for as long as their `input.touches` goes on. */
const touchscreens = new Map<string, Touchscreen>();

const inputTouches = defineCommand({
  path: ['input', 'touches'],
  summary: 'Connect to the touchscreen, for gestures that are sent while they happen.',
  description:
    'Sends one event once it is ready. When this is cancelled, a finger that is still down is lifted.',
  input: z.object({}),
  output: z.object({ id: z.string().describe('What input.touch refers to it with.') }),
  event: z.object({ id: z.string() }),
  usesDevice: true,
  errors: [...DEVICE_ERRORS, 'TOUCH_UNAVAILABLE'],
  examples: [
    { command: 'macaron input swipe 540 1800 540 600', description: 'The same for the command line' },
  ],
  stream: async function* (context) {
    const { input } = await context.device();
    const screen = await input.touchscreen({ signal: context.signal });
    const id = randomUUID();
    touchscreens.set(id, screen);
    try {
      yield { id };
      const cancelled = new Promise<void>((resolve) => {
        if (context.signal.aborted) resolve();
        else context.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      const problem = await Promise.race([screen.ended, cancelled]);
      if (problem) throw problem;
    } finally {
      touchscreens.delete(id);
      await screen.close();
    }
  },
});

const inputTouch = defineCommand({
  path: ['input', 'touch'],
  summary: 'Put a finger on the screen, move it or lift it.',
  input: z.object({
    id: z.string().describe('From input.touches.'),
    action: z.enum(['down', 'move', 'up', 'cancel']),
    x: z.number().nonnegative().describe('Horizontal position.'),
    y: z.number().nonnegative().describe('Vertical position.'),
  }),
  output: z.object({}),
  errors: ['TOUCH_UNAVAILABLE', 'NOT_ALLOWED', 'DEVICE_OFFLINE'],
  examples: [{ command: 'macaron input tap 540 1200', description: 'The same for the command line' }],
  run: async (_context, { id, action, x, y }) => {
    const screen = touchscreens.get(id);
    if (!screen) throw new MacaronError('TOUCH_UNAVAILABLE', 'There is no such connection to a touchscreen.');
    await screen.send(action, x, y);
    return {};
  },
});

/**
 * What clients of `macaron rpc` can call. This is a list, rather than every command, as the desktop app shows content that
 * comes from devices. Should that ever get to run code there, a shell or arbitrary tools must not be one call away.
 */
export const METHODS = {
  'app.clear': app.appClear,
  'app.extract': app.appExtract,
  'app.grant': app.appGrant,
  'app.info': app.appInfo,
  'app.install': app.appInstall,
  'app.launch': app.appLaunch,
  'app.list': app.appList,
  'app.permissions': app.appPermissions,
  'app.revoke': app.appRevoke,
  'app.stop': app.appStop,
  'app.uninstall': app.appUninstall,
  build: project.build,
  clean: project.clean,
  'config.inspect': environment.configInspect,
  'config.set': environment.configSet,
  'config.unset': environment.configUnset,
  'device.alias': device.deviceAlias,
  'device.connect': device.deviceConnect,
  'device.disconnect': device.deviceDisconnect,
  'device.info': device.deviceInfo,
  'device.list': device.deviceList,
  'device.pair': device.devicePair,
  'device.reboot': device.deviceReboot,
  'device.use': device.deviceUse,
  'device.watch': device.deviceWatch,
  doctor: environment.doctor,
  'emulator.clone': emulator.emulatorClone,
  'emulator.configure': emulator.emulatorConfigure,
  'emulator.create': emulator.emulatorCreate,
  'emulator.delete': emulator.emulatorDelete,
  'emulator.info': emulator.emulatorInfo,
  'emulator.list': emulator.emulatorList,
  'emulator.profiles': emulator.emulatorProfiles,
  'emulator.reset': emulator.emulatorReset,
  'emulator.restart': emulator.emulatorRestart,
  'emulator.start': emulator.emulatorStart,
  'emulator.stop': emulator.emulatorStop,
  'file.delete': file.fileDelete,
  'file.list': file.fileList,
  'file.mkdir': file.fileMkdir,
  'file.move': file.fileMove,
  'file.pull': file.filePull,
  'file.push': file.filePush,
  'input.key': debug.inputKey,
  'input.swipe': debug.inputSwipe,
  'input.tap': debug.inputTap,
  'input.touch': inputTouch,
  'input.touches': inputTouches,
  'input.text': debug.inputText,
  'java.install': environment.javaInstall,
  'java.list': environment.javaList,
  'java.use': environment.javaUse,
  'key.backup': signing.keyBackup,
  'key.create': signing.keyCreate,
  'key.delete': signing.keyDelete,
  'key.export': signing.keyExport,
  'key.forget': signing.keyForget,
  'key.import': signing.keyImport,
  'key.info': signing.keyInfo,
  'key.list': signing.keyList,
  'key.remember': signing.keyRemember,
  logs: debug.logs,
  'network.forward': network.networkForward,
  'network.list': network.networkList,
  'network.remove': network.networkRemove,
  'network.reverse': network.networkReverse,
  'project.builds': project.projectBuilds,
  'project.info': project.projectInfo,
  run: project.run,
  'screen.capture': debug.screenCapture,
  'screen.image': screenImage,
  'screen.mirror': debug.screenMirror,
  'screen.record': debug.screenRecord,
  'screen.stream': screenStream,
  'sdk.info': environment.sdkInfo,
  'sdk.install': environment.sdkInstall,
  'sdk.list': environment.sdkList,
  'sdk.search': environment.sdkSearch,
  'sdk.uninstall': environment.sdkUninstall,
  'sdk.update': environment.sdkUpdate,
  setup: environment.setup,
  sign: signing.sign,
  'sign.info': signing.signInfo,
  test: project.test,
  'ui.inspect': ui.uiInspect,
} as const;

type Methods = typeof METHODS;
export type MethodName = keyof Methods;
type Parts<M extends MethodName> = Methods[M] extends Erased<infer R, infer I, infer E> ? [R, I, E] : never;
/** What a method takes, returns and streams. */
export type MethodResult<M extends MethodName> = Parts<M>[0];
export type MethodInput<M extends MethodName> = Parts<M>[1];
export type MethodEvent<M extends MethodName> = Parts<M>[2];
