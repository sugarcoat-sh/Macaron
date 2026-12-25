/**
 * Runs the core workflow against real Android tools and a real emulator, using only the built CLI in its
 * non-interactive JSON mode.
 *
 * Usage: node scripts/e2e.ts <emulator> [extra "emulator start" options]
 *
 * Needs ANDROID_HOME with platform-tools, the emulator, a platform and build-tools, and a JDK on PATH. The
 * emulator is started if it is not running, and stopped again only in that case. Builds a copy of
 * e2e/gradle-app, for which Gradle downloads itself and its plugins the first time.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { buildFixtureApp } from './build-fixture-app.ts';
import { bin, copyGradleApp, macaron, type Output, ok } from './cli.ts';
import { buildAndSign, useTemporaryKeys } from './e2e-signing.ts';

const app = 'sh.sugarcoat.macaron.fixture';
const [emulator, ...startOptions] = process.argv.slice(2);
if (emulator === undefined) throw new Error('Usage: node scripts/e2e.ts <emulator> [start options]');

/** Input and logs take a moment to arrive, a slow emulator more so. */
async function eventually(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 1000));
  }
  throw new Error(`Never happened: ${what}`);
}

const work = mkdtempSync(join(tmpdir(), 'macaron-e2e-'));
useTemporaryKeys(work);
let startedHere = false;
try {
  const apk = buildFixtureApp(join(work, 'fixture.apk'));
  const sdk = await ok('sdk', 'info');
  assert.ok(existsSync(sdk.sdk.tools.adb));
  assert.equal((await ok('doctor')).healthy, true);
  await ok('devices');
  const listed = (await ok('emulator', 'list')).emulators.find((entry: Output) => entry.name === emulator);
  assert.ok(listed, `There is no emulator named ${emulator}`);

  startedHere = !listed.running;
  const { device } = await ok('emulator', 'start', emulator, '--wait', ...startOptions);
  assert.equal(device.status, 'ready');
  assert.equal(device.avd, emulator);
  const target = ['--device', device.id];

  // On a slow emulator, dialogs about programs that do not respond would cover the app.
  await ok('device', 'shell', ...target, '--', 'settings put global hide_error_dialogs 1');
  await ok('device', 'shell', ...target, '--', 'am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS');
  // An interrupted run leaves a copy behind that is signed with another key.
  if ((await ok('app', 'list', ...target)).apps.some((entry: Output) => entry.package === app)) {
    await ok('app', 'uninstall', app, '--yes', ...target);
  }
  const installed = await ok('app', 'install', apk, ...target);
  assert.equal(installed.app.package, app);
  const info = (await ok('app', 'info', app, ...target)).app;
  assert.deepEqual([info.versionCode, info.minSdk, info.targetSdk, info.debuggable], [1, 24, 36, true]);
  assert.equal(info.launchActivity, `${app}/.MainActivity`);

  // The screen may have turned itself off during a slow start.
  await ok('input', 'key', 'wakeup', ...target);
  await ok('device', 'shell', ...target, '--', 'wm dismiss-keyguard');
  await ok('app', 'clear', app, '--yes', ...target);
  const { launch } = await ok('app', 'launch', app, ...target);
  assert.ok(launch.pid > 0);
  const logs = async (...filter: string[]) =>
    (await ok('logs', '--app', app, '--tag', 'MacaronFixture', ...filter, ...target)).entries;
  await eventually(
    async () => (await logs()).some((entry: Output) => entry.message === 'second line: ünïcödé'),
    'log output',
  );

  const shot = (await ok('screen', 'capture', join(work, 'screen.png'), ...target)).screenshot;
  assert.ok(shot.bytes > 1000 && existsSync(shot.path));
  const { screen } = (await ok('device', 'info', ...target)).device;
  assert.deepEqual([shot.width, shot.height], [screen.width, screen.height]);

  // Android drops what is typed before the text field is ready, which takes a slow emulator a while.
  await eventually(async () => {
    const { stdout } = await ok('device', 'shell', ...target, '--', 'dumpsys input_method');
    return /mServedView=android\.widget\.EditText/.test(stdout);
  }, 'focus on the text field');
  const text = `it's "50%s" & $HOME; \\ok`;
  await ok('input', 'text', text, ...target);
  await ok('input', 'key', 'enter', ...target);
  await eventually(
    async () => (await logs()).some((entry: Output) => entry.message === `submitted: ${text}`),
    'typed text',
  );
  await ok(
    'input',
    'tap',
    String(Math.round(screen.width / 2)),
    String(Math.round(screen.height * 0.7)),
    ...target,
  );
  await eventually(
    async () => (await logs('--level', 'error')).some((entry: Output) => entry.message === 'button tapped'),
    'tap',
  );

  await ok('app', 'grant', app, 'camera', ...target);
  const permissions = (await ok('app', 'permissions', app, ...target)).permissions;
  assert.equal(permissions.find((entry: Output) => entry.name === 'android.permission.CAMERA').granted, true);
  const [extracted] = (await ok('app', 'extract', app, '--output', work, ...target)).files;
  assert.ok(existsSync(extracted));

  await ok('app', 'stop', app, ...target);
  assert.deepEqual((await ok('app', 'info', app, ...target)).app.processes, []);
  assert.equal((await macaron('app', 'uninstall', app, ...target)).error.code, 'CONFIRMATION_REQUIRED');
  await ok('app', 'uninstall', app, '--yes', ...target);
  assert.equal((await macaron('app', 'launch', app, ...target)).error.code, 'APP_NOT_FOUND');

  // Files, with a name that every shell and tool on the way could get wrong.
  const name = `it's a (photo) & $1 é.txt`;
  const remote = `/sdcard/Download/${basename(work)}`;
  mkdirSync(join(work, 'tree', 'empty'), { recursive: true });
  writeFileSync(join(work, 'tree', name), 'hello');
  const { transfer } = await ok('file', 'push', join(work, 'tree'), remote, ...target);
  assert.deepEqual([transfer.target, transfer.files, transfer.bytes], [remote, 1, 5]);
  const { entries } = await ok('file', 'list', remote, ...target);
  assert.deepEqual(
    entries.map((entry: Output) => [entry.name, entry.type]),
    [
      ['empty', 'directory'],
      [name, 'file'],
    ],
  );
  await ok('file', 'move', `${remote}/${name}`, `${remote}/empty/`, ...target);
  await ok('file', 'pull', `${remote}/empty/${name}`, join(work, 'back.txt'), ...target);
  assert.equal(readFileSync(join(work, 'back.txt'), 'utf8'), 'hello');
  assert.equal((await macaron('file', 'list', '/data/data', ...target)).error.code, 'PERMISSION_DENIED');
  writeFileSync(join(work, 'a "b".txt'), '');
  const refused = await macaron('file', 'push', join(work, 'a "b".txt'), ...target);
  assert.ok(refused.success || refused.error.code === 'INVALID_ARGUMENT');
  if (refused.success) await ok('file', 'delete', '/sdcard/Download/a "b".txt', '--yes', ...target);
  await ok('file', 'delete', remote, '--recursive', '--yes', ...target);
  assert.equal((await macaron('file', 'info', remote, ...target)).error.code, 'FILE_NOT_FOUND');

  // The device reaches a server on this computer.
  const server = createServer((socket) => socket.end('from the computer')).listen(0, '127.0.0.1');
  try {
    await new Promise((done) => server.once('listening', done));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const { rule } = await ok('network', 'reverse', '0', String(address.port), ...target);
    const port = rule.device.replace('tcp:', '');
    const answer = await ok('device', 'shell', ...target, '--', `sleep 3 | nc localhost ${port}`);
    assert.equal(answer.stdout, 'from the computer');
    const rules = async () => JSON.stringify((await ok('network', 'list', ...target)).rules);
    assert.ok((await rules()).includes(JSON.stringify(rule.device)));
    await ok('network', 'remove', port, ...target);
    assert.ok(!(await rules()).includes(JSON.stringify(rule.device)));
  } finally {
    server.close();
  }

  // A real Gradle project, in a copy so that several of these can run at once.
  const project = copyGradleApp(work);
  const variant = ['--project', project, '--variant', 'freeDebug'];
  assert.equal((await macaron('build', '--project', project)).error.code, 'VARIANT_AMBIGUOUS');
  const ran = await ok('run', ...variant, ...target);
  assert.equal(ran.build.applicationId, ran.launch.package);
  assert.ok(ran.launch.pid > 0);
  assert.equal((await ok('test', ...variant)).tests.failed, 0);
  const connected = await ok('test', '--connected', ...variant, ...target);
  assert.deepEqual([connected.tests.passed, connected.tests.device], [1, device.id]);
  // The tests leave the app where it was, and it can run again without building.
  assert.ok((await ok('app', 'info', ran.launch.package, ...target)).app);
  const again = await ok('run', '--last', ...variant, ...target);
  assert.deepEqual(again.build.artifacts, ran.build.artifacts);

  // The same through the MCP server, as a coding agent would do it.
  const agent = new Client({ name: 'e2e', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await agent.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [bin, 'mcp', '--device', device.id],
      env: process.env as Record<string, string>,
      cwd: project,
    }),
  );
  try {
    const call = async (name: string, input: Record<string, unknown> = {}): Promise<Output> => {
      const answer: Output = await agent.callTool(
        { name, arguments: input },
        { timeout: 600_000, onprogress: () => {}, resetTimeoutOnProgress: true },
      );
      console.log(`${(answer.isError ? 'error' : 'ok').padEnd(13)}  mcp ${name} ${JSON.stringify(input)}`);
      assert.ok(!answer.isError, JSON.stringify(answer.content));
      return answer.structuredContent ?? answer.content;
    };
    const { modules } = (await call('project_info')).project;
    assert.ok(modules.length > 0);
    const { launch: again } = await call('run', { variant: 'freeDebug' });
    const { element } = await call('ui_wait', { text: again.package, timeout: '30s' });
    assert.equal(element.type, 'TextView');
    assert.equal((await call('screen_capture'))[0].type, 'image');
    await call('app_stop', { package: again.package });
  } finally {
    await agent.close();
  }

  await macaron('app', 'uninstall', ran.launch.package, '--yes', ...target);

  // Release builds are not signed by Gradle, and Android refuses them until they are.
  const files = await buildAndSign(project, work);
  assert.equal((await macaron('app', 'install', files.unsigned, ...target)).success, false);
  const release = (await ok('app', 'install', files.apk, ...target)).app;
  assert.ok((await ok('app', 'launch', release.package, ...target)).launch.pid > 0);
  await ok('app', 'uninstall', release.package, '--yes', ...target);
  await ok('clean', '--project', project);

  // Copies of an emulator are independent of it.
  const copy = `${emulator}-e2e-${process.pid}`;
  await ok('emulator', 'clone', emulator, copy);
  try {
    const { ramMb } = (await ok('emulator', 'configure', copy, '--ram', '3072')).emulator;
    assert.equal(ramMb, 3072);
    await ok('emulator', 'reset', copy, '--yes');
  } finally {
    await ok('emulator', 'delete', copy, '--yes');
  }
  console.log(`Passed on Android ${device.androidVersion} (API ${device.apiLevel}).`);
} finally {
  if (startedHere) await macaron('emulator', 'stop', emulator);
  rmSync(work, { recursive: true, force: true });
}
