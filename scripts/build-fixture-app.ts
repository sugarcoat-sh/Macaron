/**
 * Builds the APK used by the end-to-end test, calling the SDK build-tools directly so that the test needs
 * neither Gradle nor a network connection. Usage: node scripts/build-fixture-app.ts [output.apk]
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const source = resolve(import.meta.dirname, '../e2e/fixture-app');

function newest(directory: string): string {
  const [name] = readdirSync(directory).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  if (name === undefined) throw new Error(`Nothing is installed in ${directory}`);
  return join(directory, name);
}

export function buildFixtureApp(output: string, versionCode = 1): string {
  const sdk = process.env.ANDROID_HOME;
  if (!sdk) throw new Error('Set ANDROID_HOME to an SDK with a platform and build-tools installed.');
  const tools = newest(join(sdk, 'build-tools'));
  const androidJar = join(newest(join(sdk, 'platforms')), 'android.jar');
  const work = mkdtempSync(join(tmpdir(), 'macaron-fixture-'));
  const run = (file: string, args: string[]) =>
    execFileSync(file, args, { cwd: work, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    mkdirSync(join(work, 'classes'));
    const unsigned = join(work, 'unsigned.apk');
    run(join(tools, 'aapt2'), [
      'link',
      '-o',
      unsigned,
      '-I',
      androidJar,
      '--manifest',
      join(source, 'AndroidManifest.xml'),
      '--min-sdk-version',
      '24',
      '--target-sdk-version',
      '36',
      '--version-code',
      String(versionCode),
      '--version-name',
      `1.0.${versionCode}`,
    ]);
    const java = readdirSync(join(source, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.java'))
      .map((name) => join(source, 'src', name));
    run('javac', [
      '-nowarn',
      '-encoding',
      'UTF-8',
      '--release',
      '11',
      '-cp',
      androidJar,
      '-d',
      join(work, 'classes'),
      ...java,
    ]);
    const classes = readdirSync(join(work, 'classes'), { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.class'))
      .map((name) => join(work, 'classes', name));
    run(join(tools, 'd8'), ['--lib', androidJar, '--min-api', '24', '--output', work, ...classes]);
    run('jar', ['-uf0', unsigned, '-C', work, 'classes.dex']);
    run(join(tools, 'zipalign'), ['-f', '4', unsigned, join(work, 'aligned.apk')]);
    // A throwaway identity, created for this build and deleted with it.
    run('keytool', [
      '-genkeypair',
      '-keystore',
      join(work, 'fixture.p12'),
      '-storetype',
      'PKCS12',
      '-storepass',
      'fixture',
      '-alias',
      'fixture',
      '-keyalg',
      'RSA',
      '-dname',
      'CN=Macaron Fixture',
      '-validity',
      '30',
    ]);
    mkdirSync(dirname(resolve(output)), { recursive: true });
    run(join(tools, 'apksigner'), [
      'sign',
      '--ks',
      join(work, 'fixture.p12'),
      '--ks-pass',
      'pass:fixture',
      '--out',
      resolve(output),
      join(work, 'aligned.apk'),
    ]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return resolve(output);
}

if (import.meta.main) console.log(buildFixtureApp(process.argv[2] ?? 'fixture.apk'));
