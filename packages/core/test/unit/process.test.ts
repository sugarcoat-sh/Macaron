import { describe, expect, it } from 'vitest';
import { MacaronError } from '../../src/errors.ts';
import { NodeProcessRunner, spawnTarget, splitLines } from '../../src/process.ts';

const runner = new NodeProcessRunner();
const node = process.execPath;
const script = (code: string) => ['-e', code];

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const item of items) result.push(item);
  return result;
}

describe('run', () => {
  it('returns output and exit code, passing arguments literally', async () => {
    const result = await runner.run(node, [
      ...script('console.log(process.argv[1]); process.exit(3)'),
      '$HOME "; ls',
    ]);
    expect(result.exitCode).toBe(3);
    expect(result.stdout.toString()).toBe('$HOME "; ls\n');
  });

  it('reports a missing executable', async () => {
    await expect(runner.run('/nope/adb', [])).rejects.toMatchObject({ code: 'TOOL_NOT_FOUND' });
  });

  it('kills the process on timeout, even if it ignores SIGTERM', async () => {
    const stubborn = script('process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)');
    await expect(runner.run(node, stubborn, { timeout: 300 })).rejects.toMatchObject({
      code: 'OPERATION_TIMEOUT',
    });
  });

  it('rejects with the reason of the signal', async () => {
    const controller = new AbortController();
    const running = runner.run(node, script('setInterval(() => {}, 1000)'), { signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    await expect(running).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' });
  });

  it('never reveals input in an error', async () => {
    const error = await runner
      .run('/nope/tool', ['sign'], { input: 'hunter2' })
      .catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(MacaronError);
    expect(JSON.stringify(error)).not.toContain('hunter2');
  });
});

describe('stream', () => {
  it('kills the process when the consumer stops early', async () => {
    const chunks = runner.stream(
      node,
      script('console.log(process.pid); setInterval(() => console.log("x"), 5)'),
    );
    let pid = 0;
    for await (const line of splitLines(chunks)) {
      pid = Number(line);
      break;
    }
    await expect
      .poll(() => {
        try {
          process.kill(pid, 0);
          return 'running';
        } catch {
          return 'gone';
        }
      })
      .toBe('gone');
  });

  it('throws when the process fails after producing output', async () => {
    const chunks = runner.stream(
      node,
      script('console.log("a"); console.error("boom"); process.exitCode = 1'),
    );
    await expect(collect(chunks)).rejects.toMatchObject({ code: 'TOOL_FAILED', message: 'boom' });
  });
});

describe('splitLines', () => {
  it('joins characters and lines cut between chunks', async () => {
    const bytes = Buffer.from('één\r\ntwo\n\nlast');
    async function* oneByOne() {
      for (const byte of bytes) yield Buffer.from([byte]);
    }
    expect(await collect(splitLines(oneByOne()))).toEqual(['één', 'two', '', 'last']);
  });
});

describe('spawnTarget on Windows', () => {
  it('starts executables directly', () => {
    expect(spawnTarget('C:\\sdk\\adb.exe', ['a b'], 'win32')).toEqual({
      file: 'C:\\sdk\\adb.exe',
      args: ['a b'],
      options: {},
    });
  });

  it('starts batch files through cmd.exe', () => {
    const target = spawnTarget(
      'C:\\my sdk\\avdmanager.bat',
      ['create', 'system-images;android-36;google_apis;x86_64'],
      'win32',
    );
    expect(target.file).toBe('cmd.exe');
    expect(target.args.at(-1)).toBe(
      '""C:\\my sdk\\avdmanager.bat" "create" "system-images;android-36;google_apis;x86_64""',
    );
  });

  it.each(['a"b', '%PATH%', 'a&calc', 'a|b', 'a^b'])('refuses to pass %s to a batch file', (argument) => {
    expect(() => spawnTarget('x.bat', [argument], 'win32')).toThrow(/not allowed on Windows/);
  });
});
