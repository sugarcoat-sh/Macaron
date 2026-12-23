import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Credentials } from '../../src/credentials.ts';
import { MacaronError } from '../../src/errors.ts';
import { distinguishedName, parseKeystore, passwordProblem, readCertificate } from '../../src/keys.ts';
import type { ProcessRunner, RunOptions } from '../../src/process.ts';
import { parseApkSignature, parseJarSignature } from '../../src/signing.ts';
import { copyZipWithout, extractZip } from '../../src/zip.ts';
import { fixture, temporaryDirectory, testHost, zip } from '../support.ts';

describe('signatures', () => {
  it('reads those of an APK', () => {
    const signed = parseApkSignature(fixture('apksigner-signed.txt'), 0);
    expect(signed).toMatchObject({ signed: true, valid: true, schemes: ['v2', 'v3'], problems: [] });
    expect(signed.certificates).toHaveLength(1);
    expect(parseApkSignature(fixture('apksigner-unsigned.txt'), 1)).toMatchObject({
      signed: false,
      valid: false,
    });
    expect(parseApkSignature(fixture('apksigner-tampered.txt'), 1)).toMatchObject({
      signed: true,
      valid: false,
      problems: [expect.stringContaining('integrity check failed')],
    });
  });

  it('does not trust the exit code of jarsigner', () => {
    const read = (name: string, exitCode = 0) =>
      parseJarSignature(fixture(`jarsigner-${name}.txt`), exitCode);
    expect(read('signed')).toMatchObject({ signed: true, valid: true, schemes: ['v1'] });
    expect(read('unsigned')).toMatchObject({ signed: false, valid: false });
    expect(read('added')).toMatchObject({ signed: true, valid: false, problems: [/added after/] });
    expect(read('tampered', 1)).toMatchObject({
      valid: false,
      problems: ['SHA-256 digest error for BundleConfig.pb'],
    });
    // Anything not understood is not valid.
    expect(parseJarSignature('something new', 0).valid).toBe(false);
  });

  it('removes a signature from a bundle and leaves the rest', async () => {
    const directory = temporaryDirectory();
    const [from, to] = [join(directory, 'a.zip'), join(directory, 'b.zip')];
    writeFileSync(
      from,
      zip([
        { name: 'META-INF/MANIFEST.MF', data: 'x' },
        { name: 'base/dex/classes.dex', data: 'code'.repeat(1000) },
        { name: 'META-INF/KEY.RSA', data: 'x' },
        { name: 'last', data: 'end', mode: 0o100755 },
      ]),
    );
    await copyZipWithout(from, to, (name) => name.startsWith('META-INF/'));
    await extractZip(to, join(directory, 'out'));
    expect(readFileSync(join(directory, 'out/base/dex/classes.dex'), 'utf8')).toBe('code'.repeat(1000));
    expect(readFileSync(join(directory, 'out/last'), 'utf8')).toBe('end');
    expect(() => readFileSync(join(directory, 'out/META-INF/KEY.RSA'))).toThrow(/ENOENT/);
  });
});

describe('keystores', () => {
  it('lists keys apart from trusted certificates', () => {
    const { format, entries } = parseKeystore(fixture('keytool-list.txt'));
    expect(format).toBe('jks');
    expect(Object.fromEntries(entries.map((entry) => [entry.alias, entry.privateKey]))).toEqual({
      rel: true,
      second: true,
      trusted: false,
    });
    const second = entries.find((entry) => entry.alias === 'second');
    expect(readCertificate(second?.certificate ?? '')).toMatchObject({
      subject: 'O=Acme, CN=second',
      algorithm: 'EC prime256v1',
      sha256: expect.stringMatching(/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/),
    });
  });

  it('escapes names in certificates', () => {
    expect(distinguishedName({ commonName: ' Ada, "Inc" + Co ', organization: 'a=b', country: 'GB' })).toBe(
      'CN=Ada\\, \\"Inc\\" \\+ Co, O=a\\=b, C=GB',
    );
  });

  it('knows which passwords Java takes', () => {
    expect(passwordProblem('s3 cr"e$t%')).toBeUndefined();
    expect(passwordProblem('short')).toMatch(/6/);
    expect(passwordProblem('pässword')).toMatch(/accents/);
    expect(passwordProblem('with\nbreak')).toBeDefined();
  });
});

describe('credential store', () => {
  /** Plays the command line tool of each system, and records how it was called. */
  function store(platform: NodeJS.Platform, broken?: string) {
    const calls: { file: string; args: readonly string[]; input: string | undefined }[] = [];
    let secret: string | undefined;
    const answer = (exitCode: number, stdout = '', stderr = '') => ({
      exitCode,
      stdout: Buffer.from(stdout),
      stderr,
    });
    const run = async (file: string, args: readonly string[], options: RunOptions = {}) => {
      const { input } = options;
      calls.push({ file, args, input });
      if (broken === 'missing') throw new MacaronError('TOOL_NOT_FOUND', `Could not find ${file}.`);
      if (broken) return answer(1, '', broken);
      if (platform === 'win32') {
        const request = JSON.parse(input ?? '') as { action: string; secret?: string };
        if (request.action === 'set') secret = request.secret;
        else if (secret === undefined) return answer(44);
        else if (request.action === 'delete') secret = undefined;
        return answer(0, request.action === 'get' ? secret : '');
      }
      const missing = platform === 'darwin' ? answer(44, '', 'could not be found') : answer(1);
      if (args[0] === 'store') secret = input;
      else if (args[0] === '-i')
        secret = Buffer.from(/-X (\w+)/.exec(input ?? '')?.[1] ?? '', 'hex').toString();
      else if (secret === undefined) return missing;
      else if (/^(?:clear|delete)/.test(args[0] ?? '')) secret = undefined;
      else return answer(0, platform === 'darwin' ? `${secret}\n` : secret);
      return answer(0);
    };
    const host = testHost('/home/me', { platform });
    return { calls, credentials: new Credentials(host, { run } as unknown as ProcessRunner) };
  }

  const SECRET = '{"keystore":"p w\\"$1"}';

  it.each(['linux', 'darwin', 'win32'] as const)('keeps secrets out of arguments on %s', async (platform) => {
    const { calls, credentials } = store(platform);
    expect(await credentials.get('/keys/a')).toBeUndefined();
    expect(await credentials.delete('/keys/a')).toBe(false);
    await credentials.set('/keys/a', 'A key', SECRET);
    expect(await credentials.get('/keys/a')).toBe(SECRET);
    expect(await credentials.delete('/keys/a')).toBe(true);
    expect(await credentials.get('/keys/a')).toBeUndefined();
    const hex = Buffer.from(SECRET).toString('hex');
    for (const { args } of calls) expect(args.join(' ')).not.toMatch(new RegExp(`p w|${hex}`));
  });

  it.each(['missing', 'Cannot autolaunch D-Bus without X11 $DISPLAY'])(
    'fails rather than store elsewhere: %s',
    async (problem) => {
      const { credentials } = store('linux', problem);
      const failure = { code: 'CREDENTIAL_STORE_UNAVAILABLE' };
      await expect(credentials.set('/keys/a', 'A key', SECRET)).rejects.toMatchObject(failure);
      await expect(credentials.get('/keys/a')).rejects.toMatchObject(failure);
    },
  );
});
