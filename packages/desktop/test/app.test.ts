/** The whole frontend, with the real backend and simulated Android tools. Only the native side is replaced. */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type App, createApp } from 'vue';
import { APP, FakeSdk, IMAGE, phone } from '../../cli/test/integration/fake-sdk.ts';
import type { BackendEvent, DropEvent } from '../src/native.ts';

let sdk: FakeSdk;
let child: ChildProcessWithoutNullStreams | undefined;
let started = 0;
let drop: (event: DropEvent) => void;
/** The newer version of the application there is, and what happened to it. */
let update: { version: string; installable: boolean; log: string[]; fails?: boolean } | undefined;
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
  openPage: async (url: string) => {
    update?.log.push(url);
  },
  checkForUpdate: async () => update ?? null,
  downloadUpdate: async (onProgress: (percent: number) => void) => {
    onProgress(50);
    update?.log.push('downloaded');
  },
  installUpdate: async () => {
    // The real one ends the backend first.
    child?.kill('SIGKILL');
    update?.log.push('installed');
    if (update?.fails) throw new Error('No space left.');
    await new Promise(() => {});
  },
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
  update = undefined;
});
afterEach(async () => {
  app.unmount();
  vi.stubGlobal('VideoDecoder', undefined);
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
async function choose(name: string, value: string): Promise<void> {
  const select = (await until(() => control(name))) as HTMLSelectElement;
  select.value = value;
  select.dispatchEvent(new Event('change'));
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

  it('passes on what the pointer does while it does it', async () => {
    const at = (type: string, x: number, y: number) => {
      const screen = document.querySelector('[aria-label="Screen of the device"]') as HTMLElement;
      screen.setPointerCapture = () => {};
      // Half the size that the simulated device has.
      screen.getBoundingClientRect = () => ({ left: 0, top: 0, width: 540, height: 1170 }) as DOMRect;
      screen.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, button: 0, pointerId: 1 }));
    };
    const shown = () => until(() => expect(document.querySelector('.screen img')).toBeTruthy());

    await open(new FakeSdk({ devices: [phone({ screen: undefined })] }));
    await click('Devices');
    await shown();
    const { width, height } = await until(() => {
      const image = Buffer.from(
        document.querySelector('.screen img')?.getAttribute('src')?.split(',')[1] ?? '',
        'base64',
      );
      return { width: image.readUInt32BE(16), height: image.readUInt32BE(20) };
    });
    const point = (x: number, y: number) =>
      `${Math.round((x / 540) * width)} ${Math.round((y / 1170) * height)}`;
    at('pointerdown', 100, 100);
    await until(() => expect(sdk.touches()).toEqual([`DOWN ${point(100, 100)}`]));
    at('pointermove', 200, 300);
    await until(() => expect(sdk.touches().at(-1)).toBe(`MOVE ${point(200, 300)}`));
    at('pointerup', 200, 300);
    await until(() => expect(sdk.touches().at(-1)).toBe(`UP ${point(200, 300)}`));
    // Without waiting in between, only the last movement is worth sending.
    at('pointerdown', 1, 1);
    for (let y = 2; y <= 50; y++) at('pointermove', 1, y);
    at('pointerup', 1, 50);
    await until(() => expect(sdk.touches().at(-1)).toBe(`UP ${point(1, 50)}`));
    expect(sdk.touches().at(-2)).toBe(`MOVE ${point(1, 50)}`);
    expect(sdk.touches().length).toBeLessThan(10);
    expect(sdk.calls('adb').some((call) => /input (tap|swipe)/.test(call.join(' ')))).toBe(false);
  });

  it('sends complete gestures to devices that only know those', async () => {
    await open(new FakeSdk({ devices: [phone({ props: { 'ro.build.version.sdk': '30' } })] }));
    await click('Devices');
    const screen = await until(() => {
      expect(document.querySelector('.screen img')).toBeTruthy();
      return document.querySelector('[aria-label="Screen of the device"]') as HTMLElement;
    });
    screen.setPointerCapture = () => {};
    screen.getBoundingClientRect = () => ({ left: 0, top: 0, width: 540, height: 1170 }) as DOMRect;
    const at = (type: string, y: number) =>
      screen.dispatchEvent(new PointerEvent(type, { clientX: 100, clientY: y, button: 0, pointerId: 1 }));
    at('pointerdown', 100);
    at('pointerup', 100);
    await until(() => expect(sdk.calls('adb').some((call) => /input tap/.test(call.join(' ')))).toBe(true));
    at('pointerdown', 100);
    at('pointermove', 600);
    at('pointerup', 900);
    await until(() => expect(sdk.calls('adb').some((call) => /input swipe/.test(call.join(' ')))).toBe(true));
    expect(sdk.touches()).toEqual([]);
    expect(text()).not.toContain('needs Android 12');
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

  it('chooses the device on the pages about one', async () => {
    const other = {
      packages: { 'com.example.second': { uid: 10140 } },
      props: { 'ro.product.model': 'Second' },
    };
    await open(new FakeSdk({ devices: [phone({ serial: 'A' }), phone({ serial: 'B', ...other })] }));
    await click('Applications');
    await sees(APP);
    await choose('Device', 'B');
    await sees('com.example.second');
    await until(() => expect(text()).not.toContain(APP));
  });

  it('pairs with a device, which appears once, and stays away after disconnecting', async () => {
    const found = 'adb-R5CT-x1y2z3._adb-tls-connect._tcp';
    const network = {
      name: 'adb-R5CT-x1y2z3',
      address: '10.0.0.1:37099',
      discovered: true,
      device: { props: { 'ro.serialno': 'R5CT', 'ro.product.model': 'Wireless' } },
    };
    await open(new FakeSdk({ network }));
    await click('Devices');
    await click('Connect over Wi-Fi');
    const submit = async (fields: Record<string, string>) => {
      const inputs = [...inDialog().querySelectorAll('input')];
      expect(inputs).toHaveLength(Object.keys(fields).length);
      for (const [index, value] of Object.values(fields).entries()) {
        const input = inputs[index] as HTMLInputElement;
        input.value = value;
        input.dispatchEvent(new Event('input'));
      }
      inDialog()
        .querySelector('form')
        ?.dispatchEvent(new Event('submit', { cancelable: true }));
    };
    await submit({ code: '000000', address: '10.0.0.1:41235' });
    await sees('Could not pair');
    await submit({ code: '123 456', address: '10.0.0.1:41235' });
    await sees('Connected to Acme Wireless');
    expect(document.querySelectorAll('dialog')).toHaveLength(0);

    // What used to make it two: adb finding it by itself, and an address given by the user.
    const both = [network.address, found].map((serial) => phone({ serial, ...network.device }));
    sdk.write({ network, devices: both });
    await until(() => expect(document.querySelectorAll('[role=option]')).toHaveLength(1));

    await click('Device actions');
    await click('Disconnect');
    await sees('It stays hidden here until you connect to it again.');
    sdk.write({ network, devices: [phone({ serial: found, ...network.device })] });
    await sees('Acme Wireless, disconnected');
    expect(document.querySelectorAll('[role=option]')).toHaveLength(0);
    await click('Use again');
    await until(() => expect(document.querySelectorAll('[role=option]')).toHaveLength(1));
  });

  describe('in a project', () => {
    const PACKAGE = 'com.example.shop';
    const variant = { name: 'debug', buildType: 'debug', flavors: [], applicationId: PACKAGE };
    const FILES = {
      'model.json': JSON.stringify([
        {
          ...{ path: ':app', directory: '$ROOT/app', type: 'application', pluginVersion: '9.5.3' },
          ...{ buildDirectory: '$ROOT/app/build', variants: [variant] },
        },
      ]),
      'assembleDebug/outputs/apk/debug/app-debug.apk': 'apk',
      'assembleDebug/outputs/apk/debug/output-metadata.json': JSON.stringify({
        applicationId: PACKAGE,
        variantName: 'debug',
        elements: [{ outputFile: 'app-debug.apk', versionCode: 1, versionName: '1.2' }],
      }),
    };

    async function openProject(files: Record<string, string>): Promise<void> {
      const fake = new FakeSdk({ devices: [phone({ packages: { [PACKAGE]: { uid: 10130 } } })] });
      const path = fake.project('shop', files);
      localStorage.setItem('macaron.projects', JSON.stringify([path]));
      await open(fake);
      await click('Builds');
      await until(() => control('Build APK'));
    }

    it('goes on while another page is shown', async () => {
      await openProject({ ...FILES, 'assembleDebug.wait': '1500' });
      const asked = () => sdk.gradleCalls().filter(({ task }) => task === ':macaronModel').length;
      await click('Build APK');
      await sees('Building debug');
      await click('Logs');
      await click('Builds');
      // The project is there at once, and so is what runs in it.
      expect(document.querySelector('main [role=status]')?.textContent).toContain('Building debug');
      expect(() => control('Build APK')).toThrow();
      await click('Logs');
      await sees('Built debug');
      await click('Show');
      await sees(/Latest builds\s*debug APK/);
      await sees('Built just now');
      // Once for the page, and once for the build.
      expect(asked()).toBe(2);

      // The build is still offered in a new window, and runs without building again.
      const builds = () => sdk.gradleCalls().filter(({ task }) => task.includes('assemble')).length;
      expect(builds()).toBe(1);
      await click('Run', () => document.querySelector('.builds'));
      await sees(`Launched ${PACKAGE}`);
      expect(builds()).toBe(1);
    });

    it('tells about a failure that happened out of sight', async () => {
      await openProject({
        ...FILES,
        'assembleDebug.wait': '500',
        'assembleDebug.txt': 'e: file:///x/Main.kt:3:5 Unresolved reference: nope\n',
      });
      await click('Build APK');
      await click('Files');
      await sees('Building debug failed');
      await click('Show');
      await sees('Unresolved reference: nope');
    });
  });

  describe('the screen', () => {
    class Decoder {
      state = 'unconfigured';
      static works = true;
      readonly #output: (frame: unknown) => void;
      readonly #error: (error: Error) => void;
      constructor({ output, error }: { output: Decoder['decode']; error: (error: Error) => void }) {
        this.#output = output;
        this.#error = error;
      }
      configure() {
        this.state = 'configured';
      }
      decode(_: unknown) {
        if (Decoder.works) this.#output({ displayWidth: 288, displayHeight: 624, close() {} });
        else this.#error(new Error('No.'));
      }
      close() {
        this.state = 'closed';
      }
    }

    it('is shown as video, and can be woken up', async () => {
      Decoder.works = true;
      vi.stubGlobal('VideoDecoder', Decoder);
      vi.stubGlobal('EncodedVideoChunk', class {});
      await open(new FakeSdk({ devices: [phone()] }));
      await click('Devices');
      await until(() => expect(document.querySelector('canvas')?.width).toBe(288));
      expect(document.querySelector('main img')).toBeNull();
      sdk.write({ devices: [phone({ asleep: true })] });
      await sees('The screen is off');
      await click('Wake it up');
      await until(() =>
        expect(sdk.calls('adb').some((call) => call.join(' ').includes('KEYCODE_WAKEUP'))).toBe(true),
      );
      sdk.write({ devices: [phone()] });
      await until(() => expect(document.querySelector('canvas')?.width).toBe(288));
    });

    it('is shown as screenshots where video does not work', async () => {
      Decoder.works = false;
      vi.stubGlobal('VideoDecoder', Decoder);
      vi.stubGlobal('EncodedVideoChunk', class {});
      await open(new FakeSdk({ devices: [phone()] }));
      await click('Devices');
      await until(() =>
        expect(document.querySelector('main img')?.getAttribute('src')).toMatch(/^data:image/),
      );
    });
  });

  it('updates itself when told to', async () => {
    update = { version: '9.9.9', installable: true, log: [] };
    await open(new FakeSdk({ devices: [phone()] }));
    await sees('Macaron 9.9.9 is available');
    await click('What’s new');
    await click('Install and restart');
    await sees('Installing the new version…');
    expect(update.log).toEqual([
      'https://github.com/sugarcoat-sh/Macaron/releases/tag/v9.9.9',
      'downloaded',
      'installed',
    ]);
    // Another backend would keep the file from being replaced on Windows.
    expect(started).toBe(1);
  });

  it('asks before an update ends what is running, and goes on if it fails', async () => {
    update = { version: '9.9.9', installable: true, log: [], fails: true };
    await open(new FakeSdk({ devices: [phone()] }));
    await sees('Macaron 9.9.9 is available');
    await click('Devices');
    picked = join(sdk.home, 'demo.mp4');
    await click('Device actions');
    await click('Record the screen…');
    await sees('Recording Acme Fake Phone');
    await click('Install and restart');
    await sees('Restart to update to 9.9.9?');
    await click('Cancel', inDialog);
    expect(update.log).toEqual(['downloaded']);
    await click('Restart to update');
    await click('Restart', inDialog);
    await sees('No space left.');
    await click('Applications');
    await sees(APP);
    expect(started).toBe(2);
  });

  it('only tells about updates it cannot install, and does not repeat itself', async () => {
    const sdk = new FakeSdk({ devices: [phone()] });
    update = { version: '9.9.9', installable: false, log: [] };
    await open(sdk);
    await sees('Macaron 9.9.9 is available');
    await click('Download…');
    expect(update.log).toEqual(['https://github.com/sugarcoat-sh/Macaron/releases/tag/v9.9.9']);
    await click('Not now');
    await until(() => expect(text()).not.toContain('9.9.9'));
    await click('Settings');
    await sees('9.9.9 is available');
  });

  it('looks for updates only when asked, if the user prefers that', async () => {
    update = { version: '9.9.9', installable: true, log: [] };
    const sdk = new FakeSdk({ devices: [phone()] });
    sdk.env.MACARON_CONFIG_DIR = join(sdk.home, 'config');
    await open(sdk);
    await click('Settings');
    const box = await until(() => {
      const found = document.querySelector<HTMLInputElement>('input[type=checkbox]');
      expect(found?.checked).toBe(true);
      return found as HTMLInputElement;
    });
    box.click();
    const file = join(sdk.home, 'config/config.json');
    await until(() => expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ updates: { check: false } }));
    app.unmount();
    await open(sdk);
    await sees('Acme Fake Phone');
    await click('Settings');
    await sees('Diagnostics');
    expect(text()).not.toContain('9.9.9');
    await click('Check for updates');
    await sees('9.9.9 is available');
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
