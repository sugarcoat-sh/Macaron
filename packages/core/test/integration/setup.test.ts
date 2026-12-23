import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Macaron } from '../../src/macaron.ts';
import { fixture, temporaryDirectory, zip } from '../support.ts';

const digest = (algorithm: string, data: Buffer) => createHash(algorithm).update(data).digest('hex');

/** Plays Google's Android CLI: installs whatever it is asked to. */
const ANDROID = `#!/bin/sh
for argument in "$@"; do
  case "$argument" in
    --sdk=*) root="\${argument#--sdk=}" ;;
    --*|sdk|install) ;;
    *) mkdir -p "$root/$argument" && echo "Pkg.Revision=1" > "$root/$argument/source.properties" ;;
  esac
done
`;

/** The servers of Google and Adoptium, offering tiny replacements of what they really offer. */
function servers(options: { corrupt?: boolean } = {}) {
  const tools = zip([
    { name: 'cmdline-tools/source.properties', data: 'Pkg.Revision=24.0\n' },
    { name: 'cmdline-tools/bin/android', data: ANDROID, mode: 0o100755 },
  ]);
  const directory = temporaryDirectory({
    'jdk-21/bin/java': '',
    'jdk-21/release': 'JAVA_VERSION="21.0.13"\n',
  });
  execFileSync('tar', ['-czf', join(directory, 'jdk.tar.gz'), '-C', directory, 'jdk-21']);
  const jdk = readFileSync(join(directory, 'jdk.tar.gz'));
  const requested: string[] = [];
  const answer = (url: string): string | Buffer => {
    if (url.endsWith('/repository2-3.xml'))
      return fixture('repository-cmdline-tools.xml').replace(
        /(<checksum type="sha1">)[0-9a-f]+/g,
        `$1${digest('sha1', tools)}`,
      );
    if (url.includes('/commandlinetools-')) return options.corrupt ? Buffer.from('nonsense') : tools;
    if (url.includes('api.adoptium.net'))
      return fixture('adoptium.json').replace(
        /"checksum": "[0-9a-f]+"/,
        `"checksum": "${digest('sha256', jdk)}"`,
      );
    if (url.includes('/temurin21-binaries/')) return jdk;
    throw new Error(`Unexpected request: ${url}`);
  };
  return {
    requested,
    fetch: async (url: string) => {
      requested.push(url);
      return new Response(new Uint8Array(Buffer.from(answer(url))));
    },
  };
}

const machine = (home: string, fetch: ReturnType<typeof servers>['fetch']) =>
  new Macaron({
    fetch,
    // A PATH without Java, but with tar and sh.
    host: { platform: 'linux', arch: 'x64', home, cwd: home, env: { PATH: '/bin' } },
  });

describe.skipIf(process.platform === 'win32')('setup', () => {
  it('installs everything on an empty computer, and nothing the second time', async () => {
    const home = temporaryDirectory();
    const { fetch, requested } = servers();
    const macaron = machine(home, fetch);
    const sdkPath = join(home, 'tools/android');
    await expect(macaron.setup({ sdkPath })).rejects.toMatchObject({ code: 'LICENSES_NOT_ACCEPTED' });
    expect(requested).toEqual([]);

    const { steps } = await macaron.setup({ sdkPath, acceptLicenses: true });
    expect(steps.slice(1).map((step) => [step.title, step.status])).toEqual([
      ['cmdline-tools;latest', 'installed'],
      ['platform-tools', 'installed'],
      ['platforms;android-36', 'installed'],
      ['build-tools;36.0.0', 'installed'],
      ['emulator', 'installed'],
      ['system-images;android-36;google_apis;x86_64', 'installed'],
    ]);
    // Later commands have to find an SDK in an unusual place.
    const later = machine(home, fetch);
    expect(await later.sdk.path()).toBe(sdkPath);
    requested.length = 0;
    expect((await later.setup()).steps.every((step) => step.status === 'present')).toBe(true);
    expect(requested).toEqual([]);
  });

  it('installs nothing from an archive that was tampered with', async () => {
    const home = temporaryDirectory();
    const macaron = machine(home, servers({ corrupt: true }).fetch);
    const sdkPath = join(home, 'sdk');
    await expect(macaron.setup({ sdkPath, acceptLicenses: true })).rejects.toMatchObject({
      code: 'CHECKSUM_MISMATCH',
    });
    expect(existsSync(join(sdkPath, 'cmdline-tools/latest'))).toBe(false);
  });

  it('installs a JDK of its own', async () => {
    const home = temporaryDirectory();
    const macaron = machine(home, servers().fetch);
    const java = await macaron.java.install(21);
    expect(java).toMatchObject({ version: '21.0.13', major: 21 });
    expect(java.home.startsWith(join(home, '.local/share/macaron/jdks'))).toBe(true);
  });
});
