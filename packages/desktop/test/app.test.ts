/** The whole frontend, with the real backend and simulated Android tools. Only the native side is replaced. */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type App, createApp } from 'vue';
import { APP, FakeSdk, IMAGE, phone } from '../../cli/test/integration/fake-sdk.ts';
import type { BackendEvent, DropEvent } from '../src/native.ts';

let sdk: FakeSdk;
let child: ChildProcessWithoutNullStreams | undefined;
let started = 0;
let drop: (event: DropEvent) => void;
/** What the next file dialog returns. */
let picked: string | undefined;

vi.mock('../src/native.ts', () => ({
  startBackend: async (onEvent: (event: BackendEvent) => void) => {
    started++;
    const [command = '', ...args] = sdk.command;
    child = spawn(command, [...args, 'rpc', '--stdio'], { env: sdk.env, cwd: sdk.cwd });
    child.stdout.setEncoding('utf8').on('data', (text: string) => onEvent({ type: 'message', text }));
    child.stdin.on('error', () => {});
    child.once('close', (code) => onEvent({ type: 'exited', code, diagnostics: 'It crashed.' }));
  },
  // Fails if the backend has ended, as the real one does.
  sendToBackend: (message: string) =>
    new Promise<void>((resolve, reject) => {
      child?.stdin.write(message, (error) => (error ? reject(error) : resolve()));
    }),
  onDrop: async (listener: typeof drop) => {
    drop = listener;
    return () => {};
  },
  onOpenSettings: async () => () => {},
  pickFile: async () => picked ?? null,
  pickFiles: async () => (picked ? [picked] : []),
  pickDirectory: async () => picked ?? null,
  pickTarget: async () => picked ?? null,
  reveal: async () => {},
  openPage: async () => {},
}));

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
  },
);

let app: App;

async function open(fake: FakeSdk): Promise<void> {
  sdk = fake;
  picked = undefined;
  // The state of the frontend is in its modules.
  vi.resetModules();
  const { default: component } = await import('../src/App.vue');
  app = createApp(component);
  document.body.innerHTML = '<div id="app"></div>';
  app.mount('#app');
}

beforeEach(() => {
  localStorage.clear();
  started = 0;
});
afterEach(async () => {
  app.unmount();
  // Until its backend has ended, this application would talk to that of the next test.
  if (child?.exitCode === null && child.signalCode === null) {
    const ended = once(child, 'close');
    child.kill('SIGKILL');
    await ended;
  }
});
afterAll(() => FakeSdk.cleanUp());

const text = () => document.body.textContent?.replaceAll(/\s+/g, ' ') ?? '';
const until = <T>(check: () => T) => vi.waitFor(check, { timeout: 10_000, interval: 20 });
const sees = (expected: string | RegExp) => until(() => expect(text()).toMatch(expected));

/** Finds what a user would call by that name. */
function control(name: string, scope: ParentNode = document): HTMLElement {
  const all = [...scope.querySelectorAll<HTMLElement>('button, [role=option], select, input')];
  const found = all.find(
    (element) => (element.getAttribute('aria-label') ?? element.textContent?.trim()) === name,
  );
  if (!found || (found as HTMLButtonElement).disabled) throw new Error(`There is no "${name}" to use.`);
  return found;
}
const click = async (name: string, scope?: () => ParentNode | null) =>
  (await until(() => control(name, scope?.() ?? undefined))).click();
const inDialog = () => {
  const dialogs = document.querySelectorAll('dialog');
  const last = dialogs[dialogs.length - 1];
  if (!last) throw new Error('There is no dialog.');
  return last;
};
async function enter(name: string, value: string): Promise<void> {
  const input = (await until(() => control(name))) as HTMLInputElement;
  input.value = value;
  input.dispatchEvent(new Event('input'));
}
const press = (key: string) =>
  window.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, cancelable: true }));

describe.skipIf(process.platform === 'win32')('the application', () => {
  it('shows devices as they come and go', async () => {
    await open(new FakeSdk({ devices: [] }));
    await sees('No device connected');
    sdk.write({ devices: [phone({ serial: 'A' })] });
    await sees(/is ready/);
    await click('Applications');
    await sees(APP);
    sdk.write({ devices: [] });
    await sees('was disconnected');
    await sees('No device connected');
  });

  it('explains why a device cannot be used', async () => {
    await open(new FakeSdk({ devices: [phone({ state: 'unauthorized' })] }));
    await sees('Not authorised');
    await click('Logs');
    await sees('allow USB debugging');
  });

  it('uninstalls only what was confirmed', async () => {
    await open(new FakeSdk({ devices: [phone()] }));
    await click('Applications');
    await click(APP);
    await click('App actions');
    await click('Uninstall…');
    await sees('Deletes all of its data permanently');
    await click('Cancel', inDialog);
    expect(sdk.read().devices[0]?.packages).toHaveProperty([APP]);
    await click('App actions');
    await click('Uninstall…');
    await click('Uninstall', inDialog);
    await sees(`Uninstalled ${APP}`);
    expect(sdk.read().devices[0]?.packages).not.toHaveProperty([APP]);
  });

  it('records the screen until it is told to stop', async () => {
    await open(new FakeSdk({ devices: [phone()] }));
    await click('Devices');
    picked = join(sdk.home, 'demo.mp4');
    await click('Device actions');
    await click('Record the screen…');
    await sees('Recording Acme Fake Phone');
    await click('Stop: Recording the screen');
    await sees('Saved demo.mp4');
    expect(existsSync(picked)).toBe(true);
  });

  it('installs what is dropped on the window', async () => {
    await open(new FakeSdk({ devices: [phone({ packages: {} })] }));
    await sees('Ready');
    drop({ type: 'over' });
    await sees('Drop to install');
    drop({ type: 'drop', paths: ['/tmp/notes.txt'] });
    await sees('Only .apk, .aab and .apks files can be installed.');
    const file = join(sdk.home, 'demo.apk');
    writeFileSync(file, '');
    drop({ type: 'drop', paths: [file] });
    await sees(/Installed demo\.apk|Installed sh\./);
    expect(sdk.calls('adb').some((call) => call.includes(file))).toBe(true);
  });

  it('follows logs, and filters what it has', async () => {
    await open(new FakeSdk({ devices: [phone()] }));
    await click('Logs');
    await sees(/tick \d/);
    await click('Pause');
    await enter('Search logs', 'nothing like this');
    await until(() => expect(document.querySelectorAll('.line')).toHaveLength(0));
    await enter('Search logs', '');
    await sees(/tick \d/);
    await sees(/Continue \([1-9]/);
    expect(document.querySelectorAll('.line').length).toBeLessThan(60);
  });

  it('browses files, and copies dropped ones there', async () => {
    await open(new FakeSdk({ devices: [phone()] }));
    await click('Files');
    await until(() => expect((control('Path') as HTMLInputElement).value).toBe('/sdcard'));
    drop({ type: 'over' });
    await sees('Drop to copy to /sdcard');
    drop({ type: 'leave' });
    await until(() => expect(text()).not.toContain('Drop to copy'));
  });

  it('creates and starts an emulator', async () => {
    const fake = new FakeSdk({ emulator: { bootAfter: 300 } });
    fake.installPackage(IMAGE);
    await open(fake);
    await click('Emulators');
    await click('Create one');
    await click('Create', inDialog);
    await sees(/Created /);
    await click('Start');
    await sees('is ready');
    await until(() => control('Stop'));
  });

  it('asks what it needs to know', async () => {
    await open(new FakeSdk({ devices: [phone()] }));
    await click('Signing');
    await click('New key');
    const fields = await until(() => [...inDialog().querySelectorAll<HTMLInputElement>('input')]);
    for (const input of fields.filter(({ required }) => required)) {
      input.value = 'release';
      input.dispatchEvent(new Event('input'));
    }
    inDialog()
      .querySelector('form')
      ?.dispatchEvent(new Event('submit', { cancelable: true }));
    // The password is a question of the backend.
    const password = await until(() => {
      const input = inDialog().querySelector<HTMLInputElement>('input[type=password]');
      if (!input) throw new Error(`It has not asked yet: ${text()}`);
      return input;
    });
    password.value = 'x';
    password.dispatchEvent(new Event('input'));
    await click('Continue', inDialog);
    await sees(/at least 6 characters/);
    await click('Cancel', inDialog);
    await until(() => expect(document.querySelectorAll('input[type=password]')).toHaveLength(0));
  });

  it('runs commands from the keyboard', async () => {
    await open(new FakeSdk({ devices: [phone()] }));
    await sees('Ready');
    press('k');
    const input = await until(() => inDialog().querySelector('input') ?? Promise.reject(new Error('None')));
    const field = (await input) as HTMLInputElement;
    field.value = 'dark theme';
    field.dispatchEvent(new Event('input'));
    await sees('Use the dark theme');
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await until(() => expect(document.documentElement.dataset.theme).toBe('dark'));
    press('5');
    await until(() => control('Search logs'));
  });

  it('can start the backend again after it crashed', async () => {
    await open(new FakeSdk({ devices: [phone()] }));
    await sees('Ready');
    child?.kill('SIGKILL');
    await sees(/stopped working\s*It crashed/);
    await click('Start it again');
    await until(() => expect(started).toBe(2));
    await until(() => control('Install app'));
  });
});
