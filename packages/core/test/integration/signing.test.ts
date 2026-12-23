import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { Credentials } from '../../src/credentials.ts';
import { currentHost } from '../../src/host.ts';
import { Macaron } from '../../src/macaron.ts';
import { NodeProcessRunner } from '../../src/process.ts';
import { temporaryDirectory, zip } from '../support.ts';

/** These use the keytool and jarsigner of a real JDK. */
const hasJdk = (() => {
  try {
    const home = process.env.JAVA_HOME;
    execFileSync(home ? join(home, 'bin', 'jarsigner') : 'jarsigner', ['-help'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const PASSWORD = 's3 cr"e$t%';

function machine(env: NodeJS.ProcessEnv = {}) {
  const home = temporaryDirectory();
  const { PATH, Path, JAVA_HOME, SystemRoot, TEMP } = process.env;
  const macaron = new Macaron({
    // An environment without a session bus, so that a keyring on this computer is left alone.
    host: {
      home,
      cwd: home,
      env: { PATH, Path, JAVA_HOME, SystemRoot, TEMP, MACARON_CONFIG_DIR: home, ...env },
    },
  });
  return { home, macaron };
}

const passwords = { keystore: PASSWORD };
const release = { purpose: 'app-signing', owner: { commonName: 'Ada, Inc' }, passwords } as const;

describe.skipIf(!hasJdk)('keys', () => {
  it('creates, backs up, deletes and restores a key', async () => {
    const { home, macaron } = machine();
    const { keys } = macaron;
    // The store of the operating system is tested separately.
    keys.credentials.delete = async () => false;
    const key = await keys.create('release', release);
    expect(key).toMatchObject({ name: 'release', format: 'pkcs12', certificate: { algorithm: 'RSA 4096' } });
    expect(Date.parse(key.certificate.validUntil)).toBeGreaterThan(Date.parse('2050-01-01'));
    if (process.platform !== 'win32') expect(statSync(key.file).mode & 0o777).toBe(0o600);
    for (const name of ['release', 'RELEASE'])
      await expect(keys.create(name, release)).rejects.toMatchObject({ code: 'KEY_EXISTS' });
    expect(readdirSync(join(home, 'keys')).sort()).toEqual(['release.json', 'release.p12']);
    expect(readFileSync(join(home, 'keys/release.json'), 'utf8')).not.toContain('cr\\"e$t');

    await keys.exportCertificate('release', 'release.pem');
    expect(readFileSync(join(home, 'release.pem'), 'utf8')).toMatch(/^-----BEGIN CERTIFICATE-----/);
    const copy = await keys.backup('release', 'copy.p12');
    await expect(keys.backup('release', 'copy.p12')).rejects.toMatchObject({ code: 'FILE_EXISTS' });
    await keys.delete('release');
    expect(await keys.list()).toEqual([]);
    await expect(keys.unlock('release')).rejects.toMatchObject({ code: 'KEY_NOT_FOUND' });

    const wrong = { purpose: 'upload', passwords: { keystore: 'nonsense' } } as const;
    await expect(keys.import(copy, 'again', wrong)).rejects.toMatchObject({ code: 'PASSWORD_WRONG' });
    expect(existsSync(join(home, 'keys/again.p12'))).toBe(false);
    const again = await keys.import(copy, 'again', { purpose: 'upload', passwords });
    expect(again.certificate).toEqual(key.certificate);
  });

  it('refuses files that are not keystores', async () => {
    const { home, macaron } = machine();
    writeFileSync(join(home, 'a.jks'), 'nonsense');
    await expect(macaron.keys.import('a.jks', 'a', { purpose: 'upload', passwords })).rejects.toMatchObject({
      code: 'KEYSTORE_INVALID',
    });
  });

  it('signs a bundle, and replaces a signature only when asked', async () => {
    const { home, macaron } = machine({ MACARON_KEYSTORE_PASSWORD: PASSWORD });
    const { keys, signing } = macaron;
    await Promise.all([keys.create('one', release), keys.create('two', release)]);
    const contents = zip([
      { name: 'BundleConfig.pb', data: 'config' },
      { name: 'base/dex/classes.dex', data: 'code' },
    ]);
    writeFileSync(join(home, 'app.aab'), contents);
    await expect(signing.sign('app.aab')).rejects.toMatchObject({ code: 'MISSING_ARGUMENT' });
    await expect(signing.verify('app.aab')).rejects.toMatchObject({ code: 'SIGNATURE_INVALID' });
    const { signature } = await signing.sign('app.aab', { key: 'one' });
    expect(signature).toMatchObject({ file: join(home, 'app-signed.aab'), valid: true, key: 'one' });
    expect(readFileSync(join(home, 'app.aab')).equals(contents)).toBe(true);

    await expect(signing.sign('app.aab', { key: 'one' })).rejects.toMatchObject({ code: 'FILE_EXISTS' });
    const replace = { key: 'two', output: 'two.aab' };
    await expect(signing.sign('app-signed.aab', replace)).rejects.toMatchObject({ code: 'ALREADY_SIGNED' });
    await signing.sign('app-signed.aab', { ...replace, replaceSignature: true });
    const report = await signing.verify('two.aab');
    expect(report.key).toBe('two');
    expect(report.certificates).toHaveLength(1);
    expect(readdirSync(home).filter((name) => name.startsWith('.macaron-'))).toEqual([]);
  });

  it('asks when the password is nowhere to be found, and fails when nobody answers', async () => {
    const { macaron } = machine();
    macaron.keys.credentials.get = async () => undefined;
    await macaron.keys.create('release', release);
    await expect(macaron.keys.unlock('release')).rejects.toMatchObject({ code: 'PASSWORD_REQUIRED' });
    const { passwords: found } = await macaron.keys.unlock('release', {
      askPasswords: async () => passwords,
    });
    expect(found).toEqual({ keystore: PASSWORD, key: PASSWORD });
  });

  it('creates the debug key once', async () => {
    const { home, macaron } = machine();
    const key = await macaron.keys.createDebug();
    expect(key).toMatchObject({ purpose: 'debug', file: join(home, '.android/debug.keystore') });
    await expect(macaron.keys.createDebug()).rejects.toMatchObject({ code: 'KEY_EXISTS' });
    await expect(macaron.keys.delete('debug')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

/** Opt-in, because it writes to the credential store of whoever runs it. CI does so on macOS and Windows. */
it.runIf(process.env.MACARON_TEST_CREDENTIAL_STORE)('uses the real credential store', async () => {
  const credentials = new Credentials(currentHost(), new NodeProcessRunner());
  const account = `/macaron tést/${process.pid}`;
  onTestFinished(() => void credentials.delete(account).catch(() => {}));
  const secret = JSON.stringify({ keystore: PASSWORD, key: 'back\\slash' });
  expect(await credentials.get(account)).toBeUndefined();
  await credentials.set(account, 'Macaron test', 'first');
  await credentials.set(account, 'Macaron test', secret);
  expect(await credentials.get(account)).toBe(secret);
  expect(await credentials.delete(account)).toBe(true);
  expect(await credentials.get(account)).toBeUndefined();
});
