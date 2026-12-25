/**
 * Lets the packaged desktop application update itself: builds it as an old and as a new version, signed with a key made for
 * this, runs the old one, and waits until the new one runs in its place. Needs a display, such as the one of xvfb-run.
 * Leaves nothing installed, but on Windows it does install and uninstall Macaron for this user.
 *
 *   npm run desktop:sidecar && node scripts/e2e-update.ts
 */
import { execFileSync, spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readPublicKey, verifySignature } from './minisign.ts';

const OLD = '0.0.1';
const NEW = '9.0.0';
const root = resolve(import.meta.dirname, '..');
// Without links in it, as Tauri does not update an application that was started through one, which the usual path on macOS has.
const work = realpathSync(mkdtempSync(join(tmpdir(), 'macaron-update-')));
const bundles = join(root, 'packages/desktop/src-tauri/target/debug/bundle');
const tauri = join(root, 'node_modules/@tauri-apps/cli/tauri.js');
const { bundle, extension, directory, platform } = {
  linux: { bundle: 'appimage', extension: '.AppImage', directory: 'appimage', platform: 'linux-x86_64' },
  darwin: {
    bundle: 'app',
    extension: '.app.tar.gz',
    directory: 'macos',
    platform: process.arch === 'arm64' ? 'darwin-aarch64' : 'darwin-x86_64',
  },
  win32: { bundle: 'nsis', extension: '-setup.exe', directory: 'nsis', platform: 'windows-x86_64' },
}[process.platform as 'linux' | 'darwin' | 'win32'];

async function step(name: string, action: () => unknown): Promise<void> {
  const start = performance.now();
  await action();
  console.log(`ok ${((performance.now() - start) / 1000).toFixed(1).padStart(6)}s  ${name}`);
}

const key = join(work, 'key');
const node = (...args: string[]) =>
  execFileSync(process.execPath, args, { cwd: join(root, 'packages/desktop'), stdio: 'inherit' });

/** The versions that asked for updates, one after the other. */
const asked: string[] = [];
let downloads = 0;
let update: { file: string; signature: string } | undefined;
const server = createServer((request, response) => {
  const url = new URL(request.url ?? '', 'http://localhost');
  if (url.pathname === '/update' && update) {
    downloads++;
    response.end(readFileSync(update.file));
    return;
  }
  if (url.pathname === '/say') {
    console.log(`    ${decodeURIComponent(url.search.slice(1))}`);
    response.end();
    return;
  }
  asked.push(url.searchParams.get('from') ?? '');
  response.setHeader('content-type', 'application/json');
  response.end(
    JSON.stringify({
      version: NEW,
      platforms: { [platform]: { url: `${address}/update`, signature: update?.signature } },
    }),
  );
});
await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

/** A page that does what the button does, as nothing can press buttons in the web view of macOS. */
const page = join(root, 'build/update-page');
mkdirSync(page, { recursive: true });
writeFileSync(join(page, 'index.html'), '<!doctype html><script src="page.js"></script>');
writeFileSync(
  join(page, 'page.js'),
  `const say = (text) => { new Image().src = 'ADDRESS/say?' + encodeURIComponent(text); };
  (async () => {
    say('The page is there.');
    const { invoke, Channel } = window.__TAURI__.core;
    await invoke('backend_start', { events: new Channel() });
    say('The backend has started.');
    const update = await invoke('update_check');
    say('Found: ' + JSON.stringify(update));
    if (!update) return;
    await invoke('update_download', { progress: new Channel() });
    say('Downloaded it.');
    await invoke('update_install');
  })().catch((error) => say('Failed: ' + error));`.replace('ADDRESS', address),
);

async function build(version: string): Promise<string> {
  rmSync(join(bundles, directory), { recursive: true, force: true });
  const config = join(work, `${version}.json`);
  writeFileSync(
    config,
    JSON.stringify({
      version,
      build: {
        beforeBuildCommand: '',
        // Relative to its own configuration. Of an absolute one, Tauri may take the drive letter for the scheme of an address.
        frontendDist: '../../../build/update-page',
      },
      // Without its policy, the page can say how it goes.
      app: { withGlobalTauri: true, security: { csp: null } },
      bundle: { createUpdaterArtifacts: true },
      plugins: {
        updater: {
          pubkey: readFileSync(`${key}.pub`, 'utf8').trim(),
          endpoints: [`${address}/latest.json?from={{current_version}}`],
          dangerousInsecureTransportProtocol: true,
        },
      },
    }),
  );
  node(tauri, 'build', '--debug', '--bundles', bundle, '--config', config);
  const found = readdirSync(join(bundles, directory)).filter((name) => name.endsWith(extension));
  if (found.length !== 1) throw new Error(`Expected one ${extension} file, and found: ${found.join(', ')}`);
  const kept = join(work, `${version}${extension}`);
  cpSync(join(bundles, directory, found[0] ?? ''), kept);
  cpSync(join(bundles, directory, `${found[0]}.sig`), `${kept}.sig`);
  return kept;
}

let stop = () => {};
try {
  process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = 'only for this test';
  node(tauri, 'signer', 'generate', '--ci', '-p', process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD, '-w', key);
  process.env.TAURI_SIGNING_PRIVATE_KEY = readFileSync(key, 'utf8');
  let old = '';
  await step(`build ${OLD}`, async () => {
    old = await build(OLD);
  });
  await step(`build ${NEW}`, async () => {
    const file = await build(NEW);
    update = { file, signature: readFileSync(`${file}.sig`, 'utf8').trim() };
    const signed = verifySignature(
      readFileSync(file),
      update.signature,
      readPublicKey(readFileSync(`${key}.pub`, 'utf8').trim()),
    );
    if (signed !== NEW) throw new Error(`It was signed for ${signed}.`);
  });

  let program = old;
  if (process.platform === 'darwin') {
    execFileSync('tar', ['-xzf', old, '-C', work]);
    program = join(work, 'Macaron.app/Contents/MacOS/macaron-desktop');
  } else if (process.platform === 'win32') {
    const installed = join(process.env.LOCALAPPDATA ?? '', 'Macaron');
    if (existsSync(installed)) throw new Error('Macaron is installed here, and this would replace it.');
    execFileSync(old, ['/S']);
    program = join(installed, 'macaron-desktop.exe');
    stop = () => {
      try {
        execFileSync('taskkill', ['/F', '/IM', 'macaron-desktop.exe', '/T']);
      } catch {}
      execFileSync(join(installed, 'uninstall.exe'), ['/S']);
    };
  }
  const signing = /^TAURI_SIGNING/;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !signing.test(name)));
  if (process.platform !== 'win32') {
    // Whatever the old version starts is in its group, the new version included.
    stop = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGTERM');
      } catch {}
    };
  }
  const child = spawn(program, [], { detached: true, env, stdio: 'inherit' });
  child.once('exit', (code, signal) => console.log(`    ${OLD} ended: ${code ?? signal}`));
  await step(`${OLD} replaces itself with ${NEW}, which starts`, async () => {
    const end = Date.now() + 90_000;
    while (!asked.includes(NEW)) {
      if (Date.now() > end)
        throw new Error(`Versions that ran: ${asked.join(', ')}. Downloads: ${downloads}.`);
      await sleep(100);
    }
  });
  await step('nothing else happens', async () => {
    await sleep(3000);
    if (asked.join() !== `${OLD},${NEW}` || downloads !== 1) {
      throw new Error(`Versions that ran: ${asked.join(', ')}. Downloads: ${downloads}.`);
    }
  });
  if (process.platform === 'darwin') {
    await step('the new version is intact', () => {
      execFileSync('codesign', ['--verify', '--deep', '--strict', join(work, 'Macaron.app')], {
        stdio: 'inherit',
      });
    });
  }
} finally {
  stop();
  server.closeAllConnections();
  server.close();
  await sleep(1000);
  rmSync(page, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
console.log('The application updates itself.');
