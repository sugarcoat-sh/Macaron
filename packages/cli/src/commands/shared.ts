import {
  type DeviceStatus,
  type DeviceSummary,
  MacaronError,
  type MacaronErrorCode,
} from '@sugarcoat.sh/macaron-core';
import { z } from 'zod';
import type { CommandContext, Suggestion } from '../define.ts';
import type { Terminal } from '../terminal.ts';

/** Errors any command that talks to a device can end with. */
export const DEVICE_ERRORS = [
  'SDK_NOT_FOUND',
  'TOOL_NOT_FOUND',
  'NO_DEVICES',
  'DEVICE_NOT_FOUND',
  'MULTIPLE_DEVICES',
  'DEVICE_UNAUTHORIZED',
  'DEVICE_OFFLINE',
  'DEVICE_NOT_READY',
] as const satisfies readonly MacaronErrorCode[];

export const packageField = z
  .string()
  .min(1)
  .describe('Package name, such as com.example.app.')
  .meta({ placeholder: 'package' });

export function statusText(terminal: Terminal, status: DeviceStatus): string {
  if (status === 'ready') return terminal.style('green', status);
  return terminal.style(status === 'booting' ? 'yellow' : 'red', status);
}

export function androidText(device: Pick<DeviceSummary, 'androidVersion' | 'apiLevel'>): string {
  if (device.androidVersion === null) return device.apiLevel === null ? '' : `API ${device.apiLevel}`;
  return `${device.androidVersion}${device.apiLevel === null ? '' : ` (API ${device.apiLevel})`}`;
}

export function sizeText(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return bytes === 1 ? '1 byte' : `${bytes} bytes`;
}

export function dateText(timestamp: string): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Lets the user pick one of the apps they installed. */
export async function pickApp(context: CommandContext): Promise<string | undefined> {
  const device = await context.device();
  const apps = await device.apps.list({ signal: context.signal });
  if (apps.length === 0) {
    throw new MacaronError('APP_NOT_FOUND', `You have not installed any apps on ${device.name}.`, {
      suggestion: 'Install one with "macaron app install", or name a system app.',
    });
  }
  return context.prompts?.select(
    'Which app?',
    apps.map((app) => ({ value: app.package, label: app.package })),
  );
}

/** For Tab: the apps the user installed. */
export async function suggestApps(context: CommandContext): Promise<Suggestion[]> {
  const device = await context.device();
  const apps = await device.apps.list({ signal: context.signal });
  return apps.map((app) => ({ value: app.package }));
}

/** For Tab: emulators, those that are running or are not, or all. */
export const suggestEmulators =
  (running?: boolean) =>
  async ({ macaron, signal }: CommandContext): Promise<Suggestion[]> =>
    (await macaron.emulators.list({ signal }))
      .filter((emulator) => running === undefined || emulator.running === running)
      .map((emulator) => ({ value: emulator.name, hint: `API ${emulator.apiLevel ?? '?'}` }));

export async function pickConnectedDevice(
  context: CommandContext,
  message = 'Which device?',
): Promise<string | undefined> {
  const devices = await context.macaron.devices.list({ signal: context.signal });
  if (devices.length === 0) return undefined;
  return context.prompts?.select(
    message,
    devices.map((device) => ({
      value: device.id,
      label: device.name,
      hint: `${device.id}, ${device.status}`,
    })),
  );
}
