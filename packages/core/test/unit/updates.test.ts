import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Config } from '../../src/config.ts';
import type { Fetch } from '../../src/download.ts';
import type { Host } from '../../src/host.ts';
import { NodeProcessRunner, type ProcessRunner } from '../../src/process.ts';
import { isNewer, type Program, Updates } from '../../src/updates.ts';
import { temporaryDirectory, testHost, zip } from '../support.ts';

const DAY_MS = 86_400_000;
const windows = process.platform === 'win32';
const tool = windows ? 'macaron.exe' : 'macaron';

function updates(fetcher: Fetch, overrides: Partial<Host> = {}, runner?: ProcessRunner) {
  const host = testHost(temporaryDirectory(), overrides);
  return {
    host,
    updates: new Updates(host, new Config(host), runner ?? new NodeProcessRunner(), fetcher),
  };
}
const offline: Fetch = () => Promise.reject(new Error('offline'));

it.each([
  ['0.0.4', '0.0.3', true],
  ['0.10.0', '0.9.9', true],
  ['0.0.3', '0.0.3', false],
  ['0.0.1', '0.0.3', false],
  ['0.1.0', '0.1.0-beta.1', true],
  ['0.1.0-beta.1', '0.1.0', false],
  ['0.1.0-beta.10', '0.1.0-beta.9', true],
  ['0.1.0-beta.1', '0.0.9', true],
])('%s is newer than %s: %s', (version, current, expected) => {
  expect(isNewer(version, current)).toBe(expected);
});

describe('how it was installed', () => {
  const kind = async (path: string, standalone: boolean, files: Record<string, string> = {}) => {
    const directory = temporaryDirectory({ [path]: '', ...files });
    const program = { version: '0.0.1', file: join(directory, path), standalone };
    return (await updates(offline).updates.installation(program)).kind;
  };
  it('is found out', async () => {
    const desktop = 'usr/bin/macaron-desktop';
    expect(await kind('home/.local/bin/macaron', true)).toBe('standalone');
    expect(await kind('opt/homebrew/Cellar/macaron/0.0.1/bin/macaron', true)).toBe('homebrew');
    expect(await kind('usr/bin/macaron', true, { [desktop]: '' })).toBe('application');
    expect(await kind('lib/node_modules/@sugarcoat.sh/macaron/dist/bin.js', false)).toBe('npm');
    expect(await kind('projects/macaron/packages/cli/dist/bin.js', false)).toBe('source');
  });

  it.skipIf(windows)('is found out behind a link', async () => {
    const directory = temporaryDirectory({ 'Cellar/macaron/0.0.1/bin/macaron': '' });
    symlinkSync(join(directory, 'Cellar/macaron/0.0.1/bin/macaron'), join(directory, 'macaron'));
    const program = { version: '0.0.1', file: join(directory, 'macaron'), standalone: true };
    expect((await updates(offline).updates.installation(program)).kind).toBe('homebrew');
  });
});

describe('the newest version', () => {
  const redirect = (location: string) => async () =>
    new Response(null, { status: 302, headers: { location } });

  it('is where GitHub leads to', async () => {
    const page = 'https://github.com/sugarcoat-sh/Macaron/releases/tag/v0.2.0';
    expect(await updates(redirect(page)).updates.latest({ kind: 'standalone' })).toBe('0.2.0');
  });

  it('is what npm has, for what came from there', async () => {
    const { updates: own } = updates(async (url) => {
      expect(url).toBe('https://registry.npmjs.org/@sugarcoat.sh/macaron/latest');
      return Response.json({ version: '0.1.9' });
    });
    expect(await own.latest({ kind: 'npm' })).toBe('0.1.9');
  });

  it.each([
    ['there are no releases', redirect('https://github.com/sugarcoat-sh/Macaron/releases')],
    ['the answer makes no sense', redirect('https://example.com/tag/v../../evil')],
    ['there is no network', offline],
  ])('is an error when %s', async (_, fetcher) => {
    await expect(updates(fetcher).updates.latest({ kind: 'standalone' })).rejects.toMatchObject({
      code: 'DOWNLOAD_FAILED',
    });
  });
});

/** A tar archive with one file, as nothing but `tar` could make one otherwise. */
function tarball(name: string, content: string): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write('0000755\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${Buffer.byteLength(content).toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136);
  header.write('        ', 148);
  header.write('0', 156);
  header.write('ustar\x0000', 257);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  const data = Buffer.alloc(Math.ceil(Buffer.byteLength(content) / 512) * 512);
  data.write(content);
  return gzipSync(Buffer.concat([header, data, Buffer.alloc(1024)]));
}

/** A release whose macaron is a script. */
function release(version: string, says = version, checksum?: string): Fetch {
  const archive = tarball('macaron', `#!/bin/sh\necho ${says}\n`);
  const sum = checksum ?? createHash('sha256').update(archive).digest('hex');
  return async (url) => {
    const base = `https://github.com/sugarcoat-sh/Macaron/releases/download/v${version}/`;
    if (url === `${base}SHA256SUMS`) {
      return new Response(`${'0'.repeat(64)}  Macaron-linux-x64.deb\n${sum}  macaron-linux-x64.tar.gz\n`);
    }
    if (url === `${base}macaron-linux-x64.tar.gz`) return new Response(new Uint8Array(archive));
    return new Response(null, { status: 404 });
  };
}

describe.skipIf(windows)('replacing a standalone program', () => {
  function installed() {
    const file = join(temporaryDirectory({ 'bin/macaron': '#!/bin/sh\necho 0.0.1\n' }), 'bin/macaron');
    return { kind: 'standalone' as const, file };
  }
  const left = (file: string) => readdirSync(dirname(file));

  it('puts the new one in its place, and leaves nothing behind', async () => {
    const installation = installed();
    const { updates: own, host } = updates(release('0.0.2'));
    const stages: string[] = [];
    await own.install(installation, '0.0.2', { onProgress: ({ stage }) => stages.push(stage) });
    const { stdout } = await new NodeProcessRunner().run(installation.file, []);
    expect(stdout.toString()).toBe('0.0.2\n');
    expect(stages).toContain('downloading');
    expect(left(installation.file)).toEqual(['macaron']);
    expect(existsSync(join(host.home, '.cache/macaron/updates/0.0.2'))).toBe(false);
  });

  it.each([
    ['was changed on the way', release('0.0.2', '0.0.2', 'f'.repeat(64)), 'CHECKSUM_MISMATCH'],
    ['is not the version it should be', release('0.0.2', '0.0.9'), 'TOOL_FAILED'],
    ['is not there', release('0.0.3'), 'DOWNLOAD_FAILED'],
  ])('changes nothing if the download %s', async (_, fetcher, code) => {
    const installation = installed();
    const before = readFileSync(installation.file, 'utf8');
    await expect(updates(fetcher).updates.install(installation, '0.0.2')).rejects.toMatchObject({ code });
    expect(readFileSync(installation.file, 'utf8')).toBe(before);
    expect(left(installation.file)).toEqual(['macaron']);
  });

  it('tells when there is no build for this system', async () => {
    const { updates: own } = updates(release('0.0.2'), { arch: 'riscv64' });
    await expect(own.install(installed(), '0.0.2')).rejects.toMatchObject({ code: 'UPDATE_NOT_POSSIBLE' });
  });

  it.skipIf(process.getuid?.() === 0)('tells when it may not', async () => {
    const installation = installed();
    chmodSync(dirname(installation.file), 0o555);
    const { updates: own } = updates(release('0.0.2'));
    await expect(own.install(installation, '0.0.2')).rejects.toMatchObject({ code: 'FILE_WRITE_FAILED' });
    // So that it can be deleted.
    chmodSync(dirname(installation.file), 0o755);
  });
});

it('replaces a program that is running on Windows', async () => {
  const file = join(temporaryDirectory({ 'macaron.exe': 'old', 'macaron.old.exe': 'older' }), 'macaron.exe');
  const archive = zip([{ name: 'macaron.exe', data: 'new' }]);
  const sum = createHash('sha256').update(archive).digest('hex');
  const real = new NodeProcessRunner();
  const runner = Object.assign(Object.create(real) as ProcessRunner, {
    run: async () => ({ exitCode: 0, stdout: Buffer.from('0.0.2\r\n'), stderr: '' }),
  });
  const { updates: own } = updates(
    async (url) =>
      url.endsWith('SHA256SUMS')
        ? new Response(`${sum}  macaron-windows-x64.zip`)
        : new Response(new Uint8Array(archive)),
    { platform: 'win32' },
    runner,
  );
  await own.install({ kind: 'standalone', file }, '0.0.2');
  expect(readFileSync(file, 'utf8')).toBe('new');
  expect(readFileSync(join(dirname(file), 'macaron.old.exe'), 'utf8')).toBe('old');
});

describe('a copy from npm', () => {
  const scenario = (root: (directory: string) => string) => {
    const directory = temporaryDirectory();
    const file = join(directory, 'lib/node_modules/@sugarcoat.sh/macaron/dist/bin.js');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '');
    const calls: string[] = [];
    const runner = {
      run: async (_: string, args: readonly string[]) => {
        calls.push(args.join(' '));
        return { exitCode: 0, stdout: Buffer.from(`${root(directory)}\n`), stderr: '' };
      },
    } as unknown as ProcessRunner;
    const { updates: own } = updates(offline, {}, runner);
    const program = { version: '0.0.1', file, standalone: false };
    return { calls, install: async () => own.install(await own.installation(program), '0.0.2') };
  };

  it('is updated with npm if that installed it for everything', async () => {
    const { calls, install } = scenario((directory) => join(directory, 'lib/node_modules'));
    await install();
    expect(calls).toEqual([
      'root --global',
      'install --global --no-fund --no-audit @sugarcoat.sh/macaron@0.0.2',
    ]);
  });

  it('is left alone otherwise', async () => {
    const { calls, install } = scenario((directory) => join(directory, 'elsewhere'));
    await expect(install()).rejects.toMatchObject({ code: 'UPDATE_NOT_POSSIBLE' });
    expect(calls).toEqual(['root --global']);
  });
});

it('leaves other copies to what installed them', async () => {
  const { updates: own } = updates(offline);
  for (const kind of ['homebrew', 'application', 'source'] as const) {
    await expect(own.install({ kind, file: '/x' }, '0.0.2')).rejects.toMatchObject({
      code: 'UPDATE_NOT_POSSIBLE',
    });
  }
});

describe('telling about a new version', () => {
  afterEach(() => vi.useRealTimers());

  it('happens once a day, with what the last look found', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const program: Program = { version: '0.0.1', file: `/bin/${tool}`, standalone: true };
    let newest = '0.0.1';
    const { updates: own } = updates(
      async () => new Response(null, { status: 302, headers: { location: `https://x/tag/v${newest}` } }),
    );
    // Nothing is known yet, so someone has to look. Only the first command starts that.
    expect(await own.news(program)).toEqual({ due: true });
    expect(await own.news(program)).toEqual({ due: false });
    await own.refresh(program);
    expect(await own.news(program)).toEqual({ due: false });

    newest = '0.0.2';
    vi.setSystemTime(Date.now() + DAY_MS + 1);
    expect(await own.news(program)).toEqual({ due: true });
    await own.refresh(program);
    expect(await own.news(program)).toEqual({ version: '0.0.2', due: false });
    expect(await own.news(program)).toEqual({ due: false });
    vi.setSystemTime(Date.now() + DAY_MS + 1);
    expect(await own.news(program)).toEqual({ version: '0.0.2', due: true });
    vi.setSystemTime(Date.now() + DAY_MS + 1);
    expect(await own.news({ ...program, version: '0.0.2' })).toEqual({ due: true });
  });

  it('can be turned off', async () => {
    const { updates: own, host } = updates(offline);
    expect(await own.wanted()).toBe(true);
    const config = new Config(host);
    await config.set('updates.check', 'false');
    expect(await config.get('updates.check')).toMatchObject({ value: 'false', source: 'user' });
    expect(await new Updates(host, config, new NodeProcessRunner(), offline).wanted()).toBe(false);
    expect(await updates(offline, { env: { MACARON_UPDATES_CHECK: '0' } }).updates.wanted()).toBe(false);
    await expect(config.set('updates.check', 'maybe')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});
