import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Config, userConfigDirectory } from '../../src/config.ts';
import { temporaryDirectory, testHost } from '../support.ts';

const user = '.config/macaron/config.json';

describe('precedence', () => {
  const files = {
    [user]: JSON.stringify({ device: 'user', sdk: { path: './sdk' } }),
    'project/macaron.config.json': JSON.stringify({ device: 'project', sdk: { path: './android/sdk' } }),
    'project/deep/er/file': '',
  };

  it('is options, environment, project, user', async () => {
    const home = temporaryDirectory(files);
    const cwd = join(home, 'project/deep/er');
    const env = { MACARON_DEVICE: 'env', ANDROID_SERIAL: 'serial' };
    const config = new Config(testHost(home, { cwd, env }), { device: 'option' });
    expect((await config.candidates('device')).map(({ value, source }) => [value, source])).toEqual([
      ['option', 'option'],
      ['env', 'environment'],
      ['serial', 'environment'],
      ['project', 'project'],
      ['user', 'user'],
    ]);
  });

  it('resolves relative paths against the file that holds them', async () => {
    const home = temporaryDirectory(files);
    const config = new Config(testHost(home, { cwd: join(home, 'project/deep') }));
    expect((await config.candidates('sdk.path')).map((entry) => entry.value)).toEqual([
      join(home, 'project/android/sdk'),
      join(home, '.config/macaron/sdk'),
    ]);
  });
});

describe('aliases', () => {
  it('merges both files, with the project winning', async () => {
    const home = temporaryDirectory({
      [user]: JSON.stringify({ aliases: { phone: 'A', tablet: 'B' } }),
      'macaron.config.json': JSON.stringify({ aliases: { phone: 'C' } }),
    });
    expect(await new Config(testHost(home)).aliases()).toEqual({ phone: 'C', tablet: 'B' });
  });
});

describe('set', () => {
  it('writes atomically, privately and without losing unknown keys', async () => {
    const home = temporaryDirectory({ [user]: JSON.stringify({ future: { setting: 1 }, device: 'old' }) });
    const config = new Config(testHost(home));
    await config.set('device', 'new');
    await config.set('aliases.phone', 'R5CT');
    const path = join(home, user);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      future: { setting: 1 },
      device: 'new',
      aliases: { phone: 'R5CT' },
    });
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    expect((await config.inspect()).ignoredKeys).toEqual([`future.setting (${path})`]);
  });

  it('keeps relative paths pointing where they did when they were typed', async () => {
    const home = temporaryDirectory({ 'app/macaron.config.json': '{}', 'app/src/file': '' });
    const cwd = join(home, 'app/src');
    for (const scope of ['user', 'project'] as const) {
      const config = new Config(testHost(home, { cwd }));
      await config.set('sdk.path', '../sdk', scope);
      expect((await config.get('sdk.path'))?.value).toBe(join(home, 'app/sdk'));
    }
    expect(JSON.parse(readFileSync(join(home, 'app/macaron.config.json'), 'utf8'))).toEqual({
      sdk: { path: 'sdk' },
    });
  });

  it('removes values and empty groups', async () => {
    const home = temporaryDirectory({ [user]: JSON.stringify({ aliases: { phone: 'A' } }) });
    const config = new Config(testHost(home));
    await config.set('aliases.phone', undefined);
    expect(JSON.parse(readFileSync(join(home, user), 'utf8'))).toEqual({});
  });

  it.each(['nope', 'sdk', 'aliases.', 'aliases.a b', '__proto__.x', 'signing.password'])(
    'rejects the key %s',
    async (key) => {
      const config = new Config(testHost(temporaryDirectory()));
      await expect(config.set(key, 'x')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    },
  );
});

describe('invalid files', () => {
  it.each([
    ['{ not json', /not valid JSON/],
    ['{"device": 5}', /not valid/],
    ['{"aliases": {"bad name": "x"}}', /not valid/],
  ])('reports %s with its path', async (content, message) => {
    const home = temporaryDirectory({ 'macaron.config.json': content });
    const attempt = new Config(testHost(home)).get('device');
    await expect(attempt).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: expect.stringMatching(message),
    });
  });
});

describe('userConfigDirectory', () => {
  it('follows the conventions of each platform', () => {
    expect(userConfigDirectory(testHost('/h', { env: { XDG_CONFIG_HOME: '/x' } }))).toBe(
      join('/x', 'macaron'),
    );
    expect(userConfigDirectory(testHost('/h', { platform: 'darwin' }))).toBe(
      join('/h', 'Library/Application Support/Macaron'),
    );
    expect(userConfigDirectory(testHost('/h', { platform: 'win32', env: { APPDATA: '/roaming' } }))).toBe(
      join('/roaming', 'Macaron'),
    );
  });
});
