/** Puts what comes with the application where Tauri looks for it. Run `npm run standalone` first. */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { crates, formatNotices, npmDependencies } from '../../../scripts/notices.ts';

const suffix = process.platform === 'win32' ? '.exe' : '';
const target = /^host: (.*)$/m.exec(execFileSync('rustc', ['-vV'], { encoding: 'utf8' }))?.[1];
if (!target) throw new Error('rustc does not say which platform this is.');
const root = resolve(import.meta.dirname, '..');
const standalone = resolve(root, '../../build/standalone');
const directory = join(root, 'src-tauri/binaries');
mkdirSync(directory, { recursive: true });
copyFileSync(join(standalone, `macaron${suffix}`), join(directory, `macaron-${target}${suffix}`));

const { dependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const names = Object.keys(dependencies).filter((name) => name !== '@sugarcoat.sh/macaron');
const window = [...npmDependencies(names, root), ...crates(join(root, 'src-tauri/Cargo.toml'), target)];
const notices = [
  formatNotices('The Macaron application', window),
  'It comes with the macaron command line tool.\n',
  readFileSync(join(standalone, 'THIRD-PARTY-NOTICES.txt'), 'utf8'),
];
writeFileSync(join(directory, 'THIRD-PARTY-NOTICES.txt'), notices.join('\n'));
