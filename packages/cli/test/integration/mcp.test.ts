import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, describe, expect, it, type TestContext } from 'vitest';
import { APP, FakeSdk, phone } from './fake-sdk.ts';

afterAll(() => FakeSdk.cleanUp());

interface Answer {
  isError?: boolean;
  content: { type: string; text?: string; data?: string; mimeType?: string }[];
  structuredContent?: Record<string, unknown>;
}

async function connect({ onTestFinished }: TestContext, sdk: FakeSdk, ...options: string[]) {
  const [command = '', ...args] = sdk.command;
  const client = new Client({ name: 'test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  const env = Object.fromEntries(Object.entries(sdk.env).filter((entry) => entry[1] !== undefined)) as Record<
    string,
    string
  >;
  const transport = new StdioClientTransport({
    command,
    args: [...args, 'mcp', ...options],
    env,
    cwd: sdk.cwd,
    stderr: 'inherit',
  });
  onTestFinished(() => client.close());
  await client.connect(transport);
  const call = async (name: string, input: Record<string, unknown> = {}, signal?: AbortSignal) =>
    (await client.callTool({ name, arguments: input }, { signal })) as Answer;
  /** The error of a call that has to fail. */
  const failure = async (name: string, input: Record<string, unknown> = {}) => {
    const answer = await call(name, input);
    expect(answer.isError).toBe(true);
    return JSON.parse(answer.content[0]?.text ?? '') as Record<string, unknown>;
  };
  const names = async () => (await client.listTools()).tools.map((tool) => tool.name);
  return { client, call, failure, names };
}

const button =
  '<hierarchy><node text="Sign in" class="android.widget.Button" package="a" clickable="true" bounds="[0,100][200,200]" /></hierarchy>';

describe.skipIf(process.platform === 'win32').concurrent('the MCP server', () => {
  it('lets an agent look at an app and use it', async (test) => {
    const sdk = new FakeSdk({ devices: [phone({ ui: [button] })] });
    const { call, client } = await connect(test, sdk);
    expect(client.getInstructions()).toContain('--allow');
    expect((await call('device_list')).structuredContent).toMatchObject({ devices: [{ id: 'PHONE1' }] });
    expect((await call('app_launch', { package: APP })).structuredContent).toMatchObject({
      launch: { package: APP },
    });
    const { structuredContent, content } = await call('ui_inspect');
    expect(structuredContent).toMatchObject({ elements: [{ text: 'Sign in' }] });
    expect(JSON.parse(content[0]?.text ?? '')).toEqual(structuredContent);
    expect((await call('ui_tap', { text: 'Sign in' })).isError).toBeFalsy();
    const [image, about] = (await call('screen_capture')).content;
    expect(image).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(
      Buffer.from(image?.data ?? '', 'base64')
        .subarray(1, 4)
        .toString(),
    ).toBe('PNG');
    expect(JSON.parse(about?.text ?? '')).toMatchObject({ device: 'PHONE1' });
    expect((await call('logs', { level: 'error' })).structuredContent).toHaveProperty('entries');
  });

  it('reports failures in a way that an agent can act on', async (test) => {
    const sdk = new FakeSdk({ devices: [phone({ serial: 'A' }), phone({ serial: 'B' })] });
    const { call, failure } = await connect(test, sdk);
    expect(await failure('app_list')).toMatchObject({
      code: 'MULTIPLE_DEVICES',
      details: { devices: ['A', 'B'] },
    });
    expect((await call('app_list', { device: 'B' })).isError).toBeFalsy();
    // A field that does not exist is a mistake, not something to ignore.
    const mistake = await call('app_list', { serial: 'B' });
    expect(mistake).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('serial') }] });
  });

  it('uses the device it was started with', async (test) => {
    const sdk = new FakeSdk({ devices: [phone({ serial: 'A' }), phone({ serial: 'B' })] });
    const { call } = await connect(test, sdk, '--device', 'B');
    expect((await call('app_launch', { package: APP })).structuredContent).toMatchObject({ device: 'B' });
  });

  it('has only the tools that the user allows', async (test) => {
    const sdk = new FakeSdk({ devices: [phone()] });
    const [careful, trusting] = await Promise.all([
      connect(test, sdk),
      connect(test, sdk, '--allow', 'destructive', 'shell', 'licenses'),
    ]);
    const extra = (await trusting.names()).filter((name) => name !== 'x');
    const usual = await careful.names();
    expect(extra.filter((name) => !usual.includes(name)).sort()).toEqual([
      'app_clear',
      'app_uninstall',
      'device_shell',
      'emulator_delete',
      'emulator_reset',
      'file_delete',
      'sdk_install',
      'sdk_uninstall',
    ]);
    await expect(careful.call('app_uninstall', { package: APP })).rejects.toThrow(/not found/);
    expect((await trusting.call('app_uninstall', { package: APP })).isError).toBeFalsy();
    const shell = await trusting.call('device_shell', { command: ['date', '+%s'] });
    expect(shell.structuredContent).toEqual({ stdout: '1797991976\n' });
  });

  it('writes only inside the directory it runs in', async (test) => {
    const sdk = new FakeSdk({ devices: [phone()] });
    sdk.cwd = join(sdk.home, 'project');
    mkdirSync(sdk.cwd);
    symlinkSync(sdk.home, join(sdk.cwd, 'link'));
    const { failure } = await connect(test, sdk);
    for (const target of ['../.bashrc', join(sdk.home, 'project-2'), 'link/.bashrc', 'link/new/file']) {
      const { code } = await failure('file_pull', { source: '/sdcard/x', target });
      expect(code, target).toBe('NOT_ALLOWED');
    }
    // This one is allowed, and fails later. How depends on the shell that stands in for the device.
    const { code } = await failure('file_pull', { source: '/sdcard/missing', target: 'new/file' });
    expect(code).toMatch(/^FILE_/);
  });

  it('signs only with the debug key', async (test) => {
    const sdk = new FakeSdk();
    writeFileSync(join(sdk.home, 'app.apk'), '');
    const { failure } = await connect(test, sdk);
    const allowed = await connect(test, sdk, '--allow', 'signing');
    expect(await failure('sign', { file: 'app.apk', key: 'release' })).toMatchObject({ code: 'NOT_ALLOWED' });
    expect(await failure('sign', { file: 'app.apk', keystore: 'debug', alias: 'x' })).toMatchObject({
      code: 'NOT_ALLOWED',
    });
    // Both get past the check, and find that there are no build tools.
    expect((await failure('sign', { file: 'app.apk', key: 'debug' })).code).toBe('TOOL_NOT_FOUND');
    expect((await allowed.failure('sign', { file: 'app.apk', key: 'release' })).code).toBe('TOOL_NOT_FOUND');
  });

  it('stops what it is doing when a call is cancelled', async (test) => {
    const sdk = new FakeSdk({ devices: [phone({ ui: [button] })] });
    const { call, names } = await connect(test, sdk);
    const controller = new AbortController();
    const waiting = call('ui_wait', { text: 'x', timeout: '1m' }, controller.signal);
    setTimeout(() => controller.abort(), 300);
    await expect(waiting).rejects.toThrow();
    expect(await names()).toContain('ui_wait');
  });
});
