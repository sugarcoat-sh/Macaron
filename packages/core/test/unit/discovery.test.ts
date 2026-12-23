import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Config } from '../../src/config.ts';
import type { Host } from '../../src/host.ts';
import { Java } from '../../src/java.ts';
import { NodeProcessRunner } from '../../src/process.ts';
import { AndroidSdk } from '../../src/sdk.ts';
import { temporaryDirectory, testHost } from '../support.ts';

function discover(host: Host) {
  const config = new Config(host);
  const java = new Java(host, config, new NodeProcessRunner(), fetch);
  return { java, sdk: new AndroidSdk(host, config, java, new NodeProcessRunner(), fetch) };
}

const tool = '#!/bin/sh\n';

describe('SDK discovery', () => {
  it('prefers ANDROID_HOME over everything on disk', async () => {
    const home = temporaryDirectory({
      'custom/platform-tools/adb': tool,
      'Android/Sdk/platform-tools/adb': tool,
    });
    const { sdk } = discover(testHost(home, { env: { ANDROID_HOME: join(home, 'custom') } }));
    expect(await sdk.locate()).toEqual({ path: join(home, 'custom'), source: 'ANDROID_HOME' });
  });

  it('continues past a stale ANDROID_HOME', async () => {
    const home = temporaryDirectory({ 'Android/Sdk/platform-tools/adb': tool });
    const { sdk } = discover(testHost(home, { env: { ANDROID_HOME: '/gone' } }));
    expect(await sdk.locate()).toEqual({ path: join(home, 'Android/Sdk'), source: 'standard location' });
  });

  it('refuses to replace a configured SDK with another one', async () => {
    const home = temporaryDirectory({
      'Android/Sdk/platform-tools/adb': tool,
      'macaron.config.json': '{"sdk":{"path":"./missing"}}',
    });
    await expect(discover(testHost(home)).sdk.locate()).rejects.toMatchObject({ code: 'SDK_NOT_FOUND' });
  });

  it('reads escaped paths from local.properties of a Capacitor project', async () => {
    const home = temporaryDirectory({ 'my sdk/platform-tools/adb': tool });
    const escaped = join(home, 'my sdk').replaceAll('\\', '\\\\').replaceAll(':', '\\:');
    const project = temporaryDirectory({ 'android/local.properties': `sdk.dir=${escaped}\n` });
    const { sdk } = discover(testHost(home, { cwd: project }));
    expect((await sdk.locate())?.path).toBe(join(home, 'my sdk'));
  });

  it('uses the newest build-tools and lists packages without running anything', async () => {
    const home = temporaryDirectory({
      'Android/Sdk/build-tools/9.0.0/aapt2': tool,
      'Android/Sdk/build-tools/36.0.0/aapt2': tool,
      'Android/Sdk/build-tools/36.0.0/source.properties':
        'Pkg.Revision=36.0.0\nPkg.Desc=Android SDK Build-Tools 36\n',
      'Android/Sdk/system-images/android-36/google_apis/x86_64/source.properties': 'Pkg.Revision=7\n',
    });
    const { sdk } = discover(testHost(home));
    expect(await sdk.findTool('aapt2')).toBe(join(home, 'Android/Sdk/build-tools/36.0.0/aapt2'));
    expect((await sdk.packages()).map(({ path, version }) => [path, version])).toEqual([
      ['build-tools;36.0.0', '36.0.0'],
      ['system-images;android-36;google_apis;x86_64', '7'],
    ]);
  });
});

describe('Java discovery', () => {
  const jdk = (path: string, version: string) => ({
    [`${path}/bin/java`]: tool,
    [`${path}/release`]: `IMPLEMENTOR="Test"\nJAVA_VERSION="${version}"\n`,
  });

  it.runIf(process.platform === 'darwin')('ignores the java of macOS that is none', async () => {
    const env = { PATH: '/usr/bin' };
    const found = await discover(testHost(temporaryDirectory(), { platform: 'darwin', env })).java.list();
    expect(found.map(({ home }) => home)).not.toContain('/usr');
  });

  it('skips versions that are too old, unless chosen explicitly', async () => {
    const files = { ...jdk('old', '1.8.0_392'), ...jdk('.jdks/new', '21.0.2') };
    const home = temporaryDirectory(files);
    const env = { PATH: join(home, 'old/bin') };
    const automatic = await discover(testHost(home, { env })).java.list();
    expect(automatic.find((entry) => entry.major === 8)?.selected).toBe(false);
    expect(automatic.find((entry) => entry.selected)?.major).toBeGreaterThanOrEqual(17);
    const explicit = await discover(
      testHost(home, { env: { ...env, JAVA_HOME: join(home, 'old') } }),
    ).java.current();
    expect(explicit).toMatchObject({ major: 8, source: 'JAVA_HOME', selected: true });
  });
});
