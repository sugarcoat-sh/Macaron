/** Things that can be done from more than one place. */
import { baseName } from '../format.ts';
import { pickFiles, pickTarget, reveal } from '../native.ts';
import { currentDevice, selectDevice } from './devices.ts';
import { notifyError } from './notices.ts';
import { perform } from './tasks.ts';

export const INSTALLABLE = /\.(apk|aab|apks)$/i;

export async function showFile(path: string): Promise<void> {
  try {
    await reveal(path);
  } catch (error) {
    notifyError(error, `Could not show ${baseName(path)}`);
  }
}

/** Several APKs are one app that comes in parts. Bundles are installed one by one. */
export async function installApps(files: string[], device = currentDevice.value?.id): Promise<void> {
  const apks = files.filter((file) => /\.apk$/i.test(file));
  const bundles = files.filter((file) => !apks.includes(file));
  for (const group of [...(apks.length > 0 ? [apks] : []), ...bundles.map((file) => [file])]) {
    const name = baseName(group[0] ?? '');
    await perform(
      'app.install',
      { files: group },
      {
        device,
        title: `Installing ${name}`,
        done: ({ app }) =>
          app
            ? {
                text: `Installed ${app.label ?? app.package}`,
                action: { label: 'Launch', run: () => void launchApp(app.package, device) },
              }
            : `Installed ${name}`,
      },
    );
  }
}

export async function chooseAndInstall(device?: string): Promise<void> {
  const files = await pickFiles('Choose apps to install', [
    { name: 'Android apps', extensions: ['apk', 'aab', 'apks'] },
  ]);
  if (files.length > 0) await installApps(files, device);
}

export async function launchApp(app: string, device = currentDevice.value?.id): Promise<void> {
  await perform(
    'app.launch',
    { package: app },
    { device, title: `Launching ${app}`, done: `Launched ${app}` },
  );
}

export async function startEmulator(name: string, options: { coldBoot?: boolean } = {}): Promise<void> {
  const result = await perform(
    'emulator.start',
    { name, wait: true, ...options },
    // The device list tells when it is ready.
    { title: `Starting ${name}` },
  );
  if (result) selectDevice(result.device.id);
}

export async function stopEmulator(name: string): Promise<void> {
  await perform('emulator.stop', { name }, { title: `Stopping ${name}` });
}

const timestamp = () => new Date().toISOString().slice(0, 19).replaceAll(':', '-');

/** Records until the user stops the task. */
export async function recordScreen(device = currentDevice.value?.id): Promise<void> {
  const file = await pickTarget('Save recording', `recording-${timestamp()}.mp4`, [
    { name: 'MP4 video', extensions: ['mp4'] },
  ]);
  if (!file) return;
  await perform(
    'screen.record',
    { file },
    {
      device,
      open: true,
      title: 'Recording the screen',
      done: ({ recording }) => ({
        text: `Saved ${baseName(recording.path)}`,
        action: { label: 'Show', run: () => void showFile(recording.path) },
      }),
    },
  );
}

export async function saveScreenshot(device = currentDevice.value?.id): Promise<void> {
  const file = await pickTarget('Save screenshot', `screenshot-${timestamp()}.png`, [
    { name: 'PNG image', extensions: ['png'] },
  ]);
  if (!file) return;
  await perform(
    'screen.capture',
    { file },
    {
      device,
      title: 'Taking a screenshot',
      done: ({ screenshot }) => ({
        text: `Saved ${baseName(screenshot.path)}`,
        action: { label: 'Show', run: () => void showFile(screenshot.path) },
      }),
    },
  );
}

/** Asks for what it needs to know, including consent to the licence of the SDK. */
export function setUp(): Promise<unknown> {
  return perform('setup', {}, { title: 'Setting up this computer', done: 'This computer is ready' });
}
