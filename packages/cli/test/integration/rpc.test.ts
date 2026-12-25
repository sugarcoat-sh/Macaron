import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterAll, describe, expect, it, type TestContext, vi } from 'vitest';
import type { MethodEvent, PromptParams } from '../../src/rpc-client.ts';
import { type Progress, RpcClient } from '../../src/rpc-client.ts';
import { APP, FakeSdk, IMAGE, phone } from './fake-sdk.ts';

afterAll(() => FakeSdk.cleanUp());

function start({ onTestFinished }: TestContext, sdk: FakeSdk) {
  const [command = '', ...args] = sdk.command;
  const child = spawn(command, [...args, 'rpc', '--stdio'], { env: sdk.env, cwd: sdk.cwd });
  onTestFinished(() => void child.kill('SIGKILL'));
  const client = new RpcClient((line) => child.stdin.write(line));
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => client.receive(chunk));
  child.once('close', () => client.close());
  return { child, client };
}

async function connect(test: TestContext, sdk: FakeSdk) {
  const { child, client } = start(test, sdk);
  await client.initialize();
  return { child, client };
}

/** Sends lines as they are, and returns that many answers. */
async function talk(test: TestContext, lines: string[], count = lines.length) {
  const { child } = start(test, new FakeSdk());
  let output = '';
  child.stdout.on('data', (chunk: string) => {
    output += chunk;
  });
  child.stdin.write(lines.map((line) => `${line}\n`).join(''));
  while (output.split('\n').length <= count) await once(child.stdout, 'data');
  return output
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe.skipIf(process.platform === 'win32').concurrent('macaron rpc', () => {
  it('answers many requests at once', async (test) => {
    const sdk = new FakeSdk({ devices: [phone({ serial: 'A' }), phone({ serial: 'B' })] });
    const { client } = await connect(test, sdk);
    const [list, launched, failed] = await Promise.allSettled([
      client.call('device.list', {}),
      client.call('app.launch', { package: APP }, { device: 'B' }),
      client.call('app.list', {}),
    ]);
    expect(list).toMatchObject({ value: { devices: [{ id: 'A' }, { id: 'B' }] } });
    expect(launched).toMatchObject({ value: { device: 'B', launch: { package: APP } } });
    expect(failed).toMatchObject({
      reason: { code: 'MULTIPLE_DEVICES', suggestion: expect.any(String), details: { devices: ['A', 'B'] } },
    });
    const image = await client.call('screen.image', {}, { device: 'A' });
    expect(Buffer.from(image.data, 'base64').subarray(1, 4).toString()).toBe('PNG');
  });

  it('does not destroy anything that was not confirmed', async (test) => {
    const sdk = new FakeSdk({ devices: [phone()] });
    const { client } = await connect(test, sdk);
    const input = { package: APP };
    await expect(client.call('app.uninstall', input)).rejects.toMatchObject({
      code: 'CONFIRMATION_REQUIRED',
      details: { plan: { effects: ['Deletes all of its data permanently'] } },
    });
    expect((await client.plan('app.uninstall', input)).summary).toContain(APP);
    expect(sdk.read().devices[0]?.packages).toHaveProperty([APP]);
    await client.call('app.uninstall', input, { confirmed: true });
    expect(sdk.read().devices[0]?.packages).not.toHaveProperty([APP]);
  });

  it('streams until it is told to stop', async (test) => {
    const sdk = new FakeSdk({ devices: [phone({ serial: 'A' })] });
    const { client } = await connect(test, sdk);
    const stop = new AbortController();
    const events: MethodEvent<'device.watch'>[] = [];
    const watching = client.stream(
      'device.watch',
      {},
      (batch) => {
        events.push(...batch);
        if (events.length === 1) sdk.write({ devices: [phone({ serial: 'A' }), phone({ serial: 'B' })] });
        if (events.length === 2) stop.abort();
      },
      { signal: stop.signal },
    );
    await watching;
    expect(events.map(({ type, device }) => [type, device.id])).toEqual([
      ['connected', 'A'],
      ['connected', 'B'],
    ]);
    // The session goes on.
    expect((await client.call('device.list', {})).devices).toHaveLength(2);
  });

  it('sends the screen as video, for as long as it is on', async (test) => {
    const sdk = new FakeSdk({ devices: [phone({ recorder: 'picky' })] });
    const { client } = await connect(test, sdk);
    const stop = new AbortController();
    const events: MethodEvent<'screen.stream'>[] = [];
    const done = client.stream('screen.stream', {}, (batch) => events.push(...batch), {
      signal: stop.signal,
    });
    const until = (check: () => void) => vi.waitFor(check, { timeout: 15_000, interval: 20 });
    const screens = () => events.flatMap(({ screen }) => screen ?? []);
    const keys = () => events.filter(({ picture }) => picture?.key);

    // The recorder of this one turns down the size at first.
    await until(() => expect(events.filter(({ picture }) => picture)).toHaveLength(11));
    expect(screens()[0]).toEqual({ on: true, width: 1080, height: 2340 });
    expect(keys()[0]?.picture?.codec).toBe('avc1.42c029');

    sdk.write({ devices: [phone({ asleep: true })] });
    await until(() => expect(screens().at(-1)?.on).toBe(false));
    sdk.write({ devices: [phone({ rotated: true })] });
    await until(() => expect(screens().at(-1)).toEqual({ on: true, width: 2340, height: 1080 }));
    await until(() => expect(keys()).toHaveLength(2));
    stop.abort();
    await done;

    const { client: other } = await connect(test, new FakeSdk({ devices: [phone({ recorder: 'fails' })] }));
    await expect(other.stream('screen.stream', {}, () => {})).rejects.toMatchObject({
      code: 'SCREEN_CAPTURE_FAILED',
      message: expect.stringContaining('unable to configure'),
    });
  });

  it('passes on touches while they happen, and lifts a finger that is left behind', async (test) => {
    const sdk = new FakeSdk({ devices: [phone()] });
    const { client } = await connect(test, sdk);
    const open = async () => {
      const stop = new AbortController();
      let done: Promise<void> | undefined;
      const id = await new Promise<string>((resolve, reject) => {
        done = client.stream('input.touches', {}, ([event]) => event && resolve(event.id), {
          signal: stop.signal,
        });
        done.catch(reject);
      });
      return { id, stop, done };
    };
    const { id, stop, done } = await open();
    await client.call('input.touch', { id, action: 'down', x: 10, y: 20 });
    expect(sdk.touches()).toEqual(['DOWN 10 20']);
    await client.call('input.touch', { id, action: 'move', x: 30, y: 40 });
    expect(sdk.touches().at(-1)).toBe('MOVE 30 40');
    stop.abort();
    await done;
    expect(sdk.touches().at(-1)).toBe('CANCEL 30 40');
    await expect(client.call('input.touch', { id, action: 'up', x: 1, y: 1 })).rejects.toMatchObject({
      code: 'TOUCH_UNAVAILABLE',
    });

    sdk.write({ devices: [phone({ touch: 'refused' })] });
    const refused = await open();
    await expect(
      client.call('input.touch', { id: refused.id, action: 'down', x: 1, y: 1 }),
    ).rejects.toMatchObject({ code: 'NOT_ALLOWED', message: expect.stringContaining('INJECT_EVENTS') });

    sdk.write({ devices: [phone({ props: { 'ro.build.version.sdk': '30' } })] });
    await expect(open()).rejects.toMatchObject({ code: 'TOUCH_UNAVAILABLE' });
  });

  it('reports progress, and cancels', async (test) => {
    const sdk = new FakeSdk({ emulator: { bootAfter: 60_000 } });
    sdk.installPackage(IMAGE);
    const { client } = await connect(test, sdk);
    await client.call('emulator.create', { name: 'pixel', image: IMAGE });
    const stop = new AbortController();
    const progress: Progress[] = [];
    const starting = client.call(
      'emulator.start',
      { name: 'pixel', wait: true },
      {
        signal: stop.signal,
        onProgress: (event) => {
          progress.push(event);
          setTimeout(() => stop.abort(), 200);
        },
      },
    );
    await expect(starting).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' });
    expect(progress[0]).toMatchObject({ operation: expect.any(String), message: expect.any(String) });
  });

  it('asks the user through the client', async (test) => {
    const sdk = new FakeSdk({ devices: [phone()] });
    const { client } = await connect(test, sdk);
    const prompts: PromptParams[] = [];
    const answers = ['nonsense', APP];
    const { launch } = await client.call('app.launch', {} as { package: string }, {
      onPrompt: async (prompt) => {
        prompts.push(prompt);
        return answers.shift() ?? null;
      },
    });
    expect(launch.package).toBe(APP);
    expect(prompts).toMatchObject([
      { kind: 'select', choices: [{ value: 'com.other' }, { value: APP }] },
      { problem: 'Choose one of these.' },
    ]);
    await expect(
      client.call('app.launch', {} as { package: string }, { onPrompt: async () => null }),
    ).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' });
    await expect(client.call('app.launch', {} as { package: string })).rejects.toMatchObject({
      code: 'MISSING_ARGUMENT',
    });
  });

  it('survives messages that make no sense', async (test) => {
    const answers = await talk(test, [
      '{"jsonrpc":"2.0","id":1,"method":"device.list"}',
      'nonsense',
      '{"id":2}',
      '{"jsonrpc":"2.0","id":3,"method":"initialize","params":{"protocolVersion":99}}',
      '{"jsonrpc":"2.0","id":4,"method":"initialize","params":{"protocolVersion":1}}',
      '{"jsonrpc":"2.0","id":5,"method":"toString"}',
      '{"jsonrpc":"2.0","id":6,"method":"device.shell"}',
      '{"jsonrpc":"2.0","id":7,"method":"device.list","params":{"nonsense":1}}',
    ]);
    const codes = Object.fromEntries(
      answers.map(({ id, error }) => [String(id), (error as { code: number } | undefined)?.code]),
    );
    expect(codes).toEqual({
      1: -32600,
      null: -32600,
      3: -32600,
      4: undefined,
      5: -32601,
      6: -32601,
      7: -32602,
    });
  });

  it('ends together with its client', async (test) => {
    const sdk = new FakeSdk({ devices: [phone()] });
    const { child, client } = await connect(test, sdk);
    const watching = client.stream('device.watch', {}, () => child.stdin.end());
    await expect(watching).rejects.toMatchObject({ code: expect.stringMatching(/DISCONNECTED|CANCELLED/) });
    if (child.exitCode === null) await once(child, 'exit');
    expect(child.exitCode).toBe(0);
    await expect(client.call('device.list', {})).rejects.toMatchObject({ code: 'DISCONNECTED' });
  });
});
