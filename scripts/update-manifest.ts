/**
 * Writes `latest.json`, which installed applications read to find out about a release and what to download. The signatures
 * end up in it, so their files are removed. Fails if one was not made with the key that applications have.
 *
 *   node scripts/update-manifest.ts 0.2.0 directory-with-the-files
 */
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readPublicKey, verifySignature } from './minisign.ts';

/** What Tauri calls each system, and what applications there replace themselves with. */
const FILES = {
  'darwin-aarch64': 'Macaron-macos-arm64.app.tar.gz',
  'darwin-x86_64': 'Macaron-macos-x64.app.tar.gz',
  'linux-x86_64': 'Macaron-linux-x64.AppImage',
  'windows-x86_64': 'Macaron-windows-x64-setup.exe',
};

const [version, directory] = process.argv.slice(2);
if (!version || !directory) throw new Error('Usage: node scripts/update-manifest.ts <version> <directory>');
const configuration = resolve(import.meta.dirname, '../packages/desktop/src-tauri/tauri.conf.json');
const { pubkey } = JSON.parse(readFileSync(configuration, 'utf8')).plugins.updater as { pubkey: string };
const signatures = readdirSync(directory).filter((name) => name.endsWith('.sig'));

if (pubkey === '') {
  if (signatures.length > 0) throw new Error(`The files are signed, but ${configuration} has no key.`);
  console.log(
    '::warning::There is no key to sign updates with. Installed applications cannot update to this.',
  );
} else {
  const key = readPublicKey(pubkey);
  const platforms = Object.fromEntries(
    Object.entries(FILES).map(([platform, name]) => {
      const file = join(directory, name);
      if (!existsSync(`${file}.sig`)) {
        throw new Error(`${name} is not signed. Is the secret TAURI_SIGNING_PRIVATE_KEY there?`);
      }
      const signature = readFileSync(`${file}.sig`, 'utf8').trim();
      const signed = verifySignature(readFileSync(file), signature, key);
      if (signed !== version) throw new Error(`${name} was signed for ${signed}, not ${version}.`);
      const url = `https://github.com/sugarcoat-sh/Macaron/releases/download/v${version}/${name}`;
      return [platform, { url, signature }];
    }),
  );
  const manifest = { version, pub_date: new Date().toISOString(), platforms };
  writeFileSync(join(directory, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const name of signatures) rmSync(join(directory, name));
  console.log(`Applications can update to ${version}.`);
}
