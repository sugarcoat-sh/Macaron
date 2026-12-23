/**
 * `node scripts/version.ts 0.2.0` sets the version everywhere. `--check v0.2.0` fails unless that is the version
 * everywhere, so that a release cannot be named one thing and be another.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const CORE = '@sugarcoat.sh/macaron-core';
const CLI = '@sugarcoat.sh/macaron';
const packages = ['core', 'cli', 'desktop'].map((name) => join(root, `packages/${name}/package.json`));
const cargo = join(root, 'packages/desktop/src-tauri/Cargo.toml');
const CARGO_VERSION = /^version = "(.*)"$/m;
const constant = join(root, 'packages/cli/src/version.ts');
const CONSTANT_VERSION = /^export const VERSION = '(.*)';$/m;

const [first = '', second = ''] = process.argv.slice(2);
const check = first === '--check';
const version = (check ? second : first).replace(/^v/, '');
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error('Usage: node scripts/version.ts [--check] <version>');
  process.exit(2);
}

if (check) {
  const wrong = packages.flatMap((file) => {
    const { name, version: own, dependencies } = JSON.parse(readFileSync(file, 'utf8'));
    const found = {
      [name]: own,
      [`${name} › ${CORE}`]: dependencies[CORE],
      [`${name} › ${CLI}`]: dependencies[CLI],
    };
    return Object.entries(found).filter(([, value]) => value !== undefined && value !== version);
  });
  const crate = CARGO_VERSION.exec(readFileSync(cargo, 'utf8'))?.[1];
  if (crate !== version) wrong.push(['Cargo.toml', crate]);
  const printed = CONSTANT_VERSION.exec(readFileSync(constant, 'utf8'))?.[1];
  if (printed !== version) wrong.push(['version.ts', printed]);
  if (wrong.length > 0) {
    console.error(`Not ${version}:\n${wrong.map(([name, value]) => `  ${name}: ${value}`).join('\n')}`);
    process.exit(1);
  }
} else {
  for (const file of packages) {
    const text = readFileSync(file, 'utf8')
      .replace(/^ {2}"version": ".*"/m, `  "version": "${version}"`)
      // Exactly this one, as both are released together.
      .replace(/^( {4}"@sugarcoat\.sh\/macaron(?:-core)?": )".*"/gm, `$1"${version}"`);
    writeFileSync(file, text);
  }
  writeFileSync(cargo, readFileSync(cargo, 'utf8').replace(CARGO_VERSION, `version = "${version}"`));
  writeFileSync(
    constant,
    readFileSync(constant, 'utf8').replace(CONSTANT_VERSION, `export const VERSION = '${version}';`),
  );
  // Updates the lock files, and nothing else in them.
  const options = { cwd: root, stdio: 'inherit' } as const;
  execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts'], {
    ...options,
    shell: process.platform === 'win32',
  });
  execFileSync('cargo', ['update', '--workspace', '--offline', '--manifest-path', cargo], options);
}
