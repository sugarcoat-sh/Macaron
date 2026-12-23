/**
 * Puts what was built on this computer into `build/release`, under the names that `install.sh` and the download links
 * expect. Run `npm run desktop:build` first, or `npm run standalone` and pass `--cli-only`.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const standalone = join(root, 'build/standalone');
const out = join(root, 'build/release');
const system = { linux: 'linux', darwin: 'macos', win32: 'windows' }[process.platform as string];
if (!system) throw new Error(`There are no releases for ${process.platform}.`);
const platform = `${system}-${process.arch}`;
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const files = [system === 'windows' ? 'macaron.exe' : 'macaron', 'LICENSE', 'THIRD-PARTY-NOTICES.txt'];
copyFileSync(join(root, 'LICENSE'), join(standalone, 'LICENSE'));
const archive = join(out, `macaron-${platform}.${system === 'windows' ? 'zip' : 'tar.gz'}`);
if (system === 'windows') {
  // The tar of Windows, unlike the one of Git, can write ZIP files.
  const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/tar.exe');
  execFileSync(tar, ['-a', '-c', '-f', archive, '-C', standalone, ...files], { stdio: 'inherit' });
} else {
  const owner = system === 'linux' ? ['--owner=0', '--group=0'] : ['--uid=0', '--gid=0'];
  execFileSync('tar', ['-c', '-z', ...owner, '-f', archive, '-C', standalone, ...files], {
    stdio: 'inherit',
  });
}

if (!process.argv.includes('--cli-only')) {
  const bundles = join(root, 'packages/desktop/src-tauri/target/release/bundle');
  const wanted = { linux: ['.deb', '.rpm', '.AppImage'], macos: ['.dmg'], windows: ['.exe'] }[system] ?? [];
  for (const extension of wanted) {
    // Tauri keeps the tools it makes AppImages with next to them.
    const found = readdirSync(bundles, { recursive: true, encoding: 'utf8' }).filter(
      (name) => extname(name) === extension && !/\.AppDir|\btools\b/.test(name),
    );
    if (found.length !== 1) throw new Error(`Expected one ${extension} file, and found: ${found.join(', ')}`);
    const suffix = system === 'windows' ? '-setup' : '';
    copyFileSync(join(bundles, found[0] ?? ''), join(out, `Macaron-${platform}${suffix}${extension}`));
  }
}
console.log(readdirSync(out).join('\n'));
