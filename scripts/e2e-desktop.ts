/**
 * Drives the packaged desktop application as a user would, with the backend that comes with it and simulated Android tools.
 * Needs a Debian package, WebKitWebDriver (package webkit2gtk-driver) and a display, such as the one of xvfb-run.
 *
 *   xvfb-run node scripts/e2e-desktop.ts packages/desktop/src-tauri/target/release/bundle/deb/Macaron_0.0.1_amd64.deb
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { APP, FakeSdk, phone } from '../packages/cli/test/integration/fake-sdk.ts';

const [, , archive, ...others] = process.argv;
// Old builds stay next to new ones, and a pattern matches both.
if (!archive || others.length > 0) throw new Error('Pass the .deb file to test, and only that.');
const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
const PORT = 4477;

const sdk = new FakeSdk({ devices: [phone()] });
// A folder with few entries, and one that has to be scrolled.
for (const [directory, count] of [
  ['few', 2],
  ['many', 200],
] as const) {
  const path = join(sdk.sdk, 'sdcard', directory);
  mkdirSync(path);
  for (let index = 1; index <= count; index++) writeFileSync(join(path, `${directory}-${index}.txt`), '');
}
const unpacked = join(sdk.home, 'unpacked');
execFileSync('dpkg-deb', ['-x', archive, unpacked]);
const binary = join(unpacked, 'usr/bin/macaron-desktop');
const driver = spawn('WebKitWebDriver', [`--port=${PORT}`], {
  env: {
    ...sdk.env,
    DISPLAY: process.env.DISPLAY,
    XAUTHORITY: process.env.XAUTHORITY,
    // Without these, Tauri does not let anything control the window.
    TAURI_AUTOMATION: 'true',
    TAURI_WEBVIEW_AUTOMATION: 'true',
  },
  stdio: 'inherit',
});

async function request(method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const { value } = (await response.json()) as { value: unknown };
  if (!response.ok) throw new Error(`${path}: ${JSON.stringify(value)}`);
  return value;
}

async function retry<T>(what: string, action: () => Promise<T>, timeout = 20_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    try {
      return await action();
    } catch (error) {
      if (Date.now() > end) throw new Error(`Gave up on: ${what}`, { cause: error });
      await sleep(50);
    }
  }
}

let session = '';
async function step(name: string, action: () => Promise<unknown>): Promise<void> {
  const start = performance.now();
  await action();
  console.log(`ok ${((performance.now() - start) / 1000).toFixed(1).padStart(6)}s  ${name}`);
}

const byName = (name: string) =>
  `//*[self::button or self::input][normalize-space()="${name}" or @aria-label="${name}"][not(@disabled)]`;
const find = async (xpath: string) =>
  ((await request('POST', `${session}/element`, { using: 'xpath', value: xpath })) as Record<string, string>)[
    ELEMENT
  ];
const click = (name: string, scope = '') =>
  retry(`click ${name}`, async () =>
    request('POST', `${session}/element/${await find(scope + byName(name))}/click`, {}),
  );
/** Everything on the page. The driver has its own command for this, which leaves out texts that are cut off. */
const text = async () =>
  String(
    await request('POST', `${session}/execute/sync`, {
      script: 'return document.body.textContent',
      args: [],
    }),
  );
const sees = (expected: string) =>
  retry(`see ${expected}`, async () => {
    if (!(await text()).includes(expected)) throw new Error(await text());
  });

const run = (script: string, ...args: unknown[]) =>
  request('POST', `${session}/execute/sync`, { script, args });

/** Opens the menu of a file, which has to be next to its button, and nothing may cover or cut it off. */
async function opensMenu(file: string): Promise<void> {
  const name = `Actions for ${file}`;
  await click(name);
  const problem = await run(
    `
      const button = document.querySelector('[aria-label="' + arguments[0] + '"]').getBoundingClientRect();
      const menu = document.querySelector('[role=menu]');
      if (!menu) return 'There is no menu.';
      const box = menu.getBoundingClientRect();
      const gap = box.top >= button.bottom ? box.top - button.bottom : button.top - box.bottom;
      if (gap < 0 || gap > 10 || Math.abs(box.right - button.right) > 2)
        return 'It is at ' + JSON.stringify(box) + ', and its button at ' + JSON.stringify(button);
      const hidden = [...menu.children].filter((item) => {
        const { x, y, width, height } = item.getBoundingClientRect();
        return document.elementFromPoint(x + width / 2, y + height / 2) !== item;
      });
      return hidden.length > 0 ? 'Not to be seen: ' + hidden.map((item) => item.textContent.trim()) : null;`,
    name,
  );
  if (problem) throw new Error(`The menu of ${file}: ${problem}`);
}

/** Ids of the running backends that belong to this build. */
function backends(): number[] {
  const command = `${join(dirname(binary), 'macaron')}\0rpc\0--stdio\0`;
  return readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .filter((id) => {
      try {
        return readFileSync(`/proc/${id}/cmdline`, 'utf8') === command;
      } catch {
        return false;
      }
    })
    .map(Number);
}

try {
  await step('starts, and finds the device', async () => {
    const capabilities = { alwaysMatch: { 'webkitgtk:browserOptions': { binary, args: [] } } };
    const { sessionId } = (await retry('start the application', () =>
      request('POST', '/session', { capabilities }),
    )) as { sessionId: string };
    session = `/session/${sessionId}`;
    await sees('Acme Fake Phone');
    await sees('This computer');
  });
  await step('shows the screen', async () => {
    await click('Devices');
    // Whether it is video depends on the codecs of this system. Without them, it takes screenshots.
    const shown = await retry('see the screen', async () => {
      const kind = await request('POST', `${session}/execute/sync`, {
        script: `
          const canvas = document.querySelector('main canvas');
          const pixels = canvas?.width === 288 && canvas.getContext('2d').getImageData(0, 0, 288, 624).data;
          if (pixels && pixels.some((value, index) => index % 4 !== 3 && value !== 0)) return 'video';
          return document.querySelector('main img[src^="data:image/png"]') ? 'screenshots' : null;`,
        args: [],
      });
      if (!kind) throw new Error('Nothing is shown.');
      return kind;
    });
    console.log(`   as ${shown}`);
  });
  await step('passes on a drag while it happens', async () => {
    const screen = { [ELEMENT]: await find('//*[@aria-label="Screen of the device"]') };
    const pointer = (...actions: object[]) =>
      request('POST', `${session}/actions`, {
        actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions }],
      });
    const move = (y: number) => ({ type: 'pointerMove', duration: 50, origin: screen, x: 0, y });
    /** A pixel of the picture is a few of the device. */
    const near = (value: string | undefined, expected: number) => Math.abs(Number(value) - expected) < 10;
    const arrives = (action: string, y?: number) =>
      retry(`receive ${action}`, async () => {
        const [last, atX, atY] = sdk.touches().at(-1)?.split(' ') ?? [];
        if (last !== action || !near(atX, 540) || (y !== undefined && !near(atY, y)))
          throw new Error(sdk.touches().join(', '));
      });
    await pointer(move(100), { type: 'pointerDown', button: 0 });
    await arrives('DOWN');
    await pointer(move(0));
    await arrives('MOVE', 1170);
    await pointer({ type: 'pointerUp', button: 0 });
    await arrives('UP', 1170);
  });
  await step('uninstalls after a confirmation', async () => {
    await click('Applications');
    await click(APP);
    await click('App actions');
    await click('Uninstall…');
    await sees('Deletes all of its data permanently');
    await click('Uninstall', '//dialog');
    await sees(`Uninstalled ${APP}`);
  });
  await step('shows the actions of a file next to it', async () => {
    await click('Files');
    await click('few');
    await opensMenu('few-1.txt');
    await click('Up');
    await click('many');
    await sees('many-1.txt');
    await run(`document.querySelector('.virtual').scrollTop = 3000;`);
    await opensMenu('many-95.txt');
    await click('Delete…');
    await click('Delete', '//dialog');
    await sees('Deleted many-95.txt');
  });
  await step('follows logs', async () => {
    await click('Logs');
    await sees('tick 10');
  });
  await step('has a frontend that can neither load nor run anything else', async () => {
    const blocked = await request('POST', `${session}/execute/async`, {
      script: `
        const done = arguments[0];
        const invoke = window.__TAURI_INTERNALS__.invoke;
        const refused = (work) => work.then(() => false, () => true);
        Promise.all([
          refused(fetch('https://example.com')),
          refused(invoke('plugin:opener|open_url', { url: 'https://example.com' })),
          refused(invoke('plugin:opener|open_path', { path: '/etc/passwd' })),
          refused(invoke('plugin:webview|create_webview_window', { options: { label: 'x', url: 'https://example.com' } })),
          refused(invoke('plugin:updater|check')),
          refused(invoke('plugin:updater|download_and_install', { rid: 1 })),
          refused(invoke('backend_send', { message: '{}\\n{}' })),
        ]).then(done);`,
      args: [],
    });
    if (!Array.isArray(blocked) || blocked.length !== 7 || blocked.includes(false))
      throw new Error(`Allowed: ${JSON.stringify(blocked)}`);
  });
  await step('recovers from a crash of the backend', async () => {
    const [id, ...others] = backends();
    if (!id || others.length > 0) throw new Error('There has to be exactly one backend.');
    process.kill(id, 'SIGKILL');
    await sees('Macaron stopped working');
    await click('Start it again');
    await sees('Logs');
    await click('Overview');
    await sees('Acme Fake Phone');
  });
  await step('ends its backend when it is closed', async () => {
    await request('DELETE', session);
    await retry('see it end', async () => {
      if (backends().length > 0) throw new Error('It still runs.');
    });
  });
  console.log('Passed.');
} finally {
  driver.kill();
  await FakeSdk.cleanUp();
}
