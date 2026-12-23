/**
 * Builds a release of e2e/gradle-app as an APK and as an App Bundle, and signs both with a new key, using the real
 * tools. Part of e2e.ts, and on its own a test that needs no device.
 *
 * Usage: node scripts/e2e-signing.ts
 *
 * Needs ANDROID_HOME with a platform and build-tools, and a JDK on PATH.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyGradleApp, macaron, ok } from './cli.ts';

/** Keeps the keys made here apart from real ones. */
export function useTemporaryKeys(work: string): void {
  process.env.MACARON_CONFIG_DIR = join(work, 'config');
  process.env.MACARON_KEYSTORE_PASSWORD = `it's "50%" $HOME`;
}

export async function buildAndSign(project: string, work: string) {
  const build = ['build', '--project', project, '--variant', 'freeRelease'];
  const [unsigned] = (await ok(...build)).build.artifacts;
  assert.equal((await macaron('sign', 'verify', unsigned.path)).error.code, 'SIGNATURE_INVALID');
  const owner = 'Macaron, "e2e"';
  const { key } = await ok('key', 'create', 'e2e', '--purpose', 'app-signing', '--owner', owner);

  const { signature } = await ok('sign', unsigned.path, '--key', 'e2e', '--output', join(work, 'signed.apk'));
  assert.deepEqual([signature.valid, signature.aligned, signature.key], [true, true, 'e2e']);
  assert.equal(signature.certificates[0].sha256, key.certificate.sha256);
  assert.equal((await macaron('sign', signature.file, '--key', 'e2e')).error.code, 'ALREADY_SIGNED');

  const [bundle] = (await ok(...build, '--format', 'aab')).build.artifacts;
  // The way CI does it: with a keystore that Macaron does not manage.
  await ok('key', 'backup', 'e2e', join(work, 'ci.p12'));
  const signed = join(work, 'signed.aab');
  await ok('sign', bundle.path, '--keystore', join(work, 'ci.p12'), '--output', signed);
  assert.equal((await ok('sign', 'verify', signed)).signature.key, 'e2e');
  return { unsigned: unsigned.path as string, apk: signature.file as string };
}

if (import.meta.main) {
  const work = mkdtempSync(join(realpathSync(tmpdir()), 'macaron-e2e-'));
  try {
    useTemporaryKeys(work);
    await buildAndSign(copyGradleApp(work), work);
    console.log('Passed.');
  } finally {
    // The Gradle daemon on Windows holds on to files for a while.
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 1000 });
  }
}
