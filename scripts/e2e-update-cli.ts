/**
 * Lets the standalone command line tool replace itself with a release that is served here: the same program, built with a
 * higher version. Works on a copy, in a directory of its own.
 *
 *   npm run standalone && node scripts/e2e-update-cli.ts
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { VERSION } from '../packages/cli/src/version.ts';

const windows = process.platform === 'win32';
const name = windows ? 'macaron.exe' : 'macaron';
const NEW = '99.0.0';
const root = resolve(import.meta.dirname, '..');
const standalone = join(root, 'build/standalone');
const system = { linux: 'linux', darwin: 'macos', win32: 'windows' }[process.platform as string];
const archiveName = `macaron-${system}-${process.arch}.${windows ? 'zip' : 'tar.gz'}`;

const work = mkdtempSync(join(tmpdir(), 'macaron-update-'));
const file = join(work, 'bin', name);
const saved = join(work, 'saved');
cpSync(standalone, saved, { recursive: true });
cpSync(join(standalone, name), file);

const constant = join(root, 'packages/cli/dist/version.js');
const original = readFileSync(constant, 'utf8');
const archive = join(work, archiveName);
try {
  writeFileSync(constant, original.replace(`'${VERSION}'`, `'${NEW}'`));
  execFileSync(process.execPath, [join(root, 'scripts/build-standalone.ts')], { stdio: 'inherit' });
  const tar = windows ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/tar.exe') : 'tar';
  execFileSync(tar, [windows ? '-acf' : '-czf', archive, '-C', standalone, name]);
} finally {
  writeFileSync(constant, original);
  rmSync(standalone, { recursive: true, force: true });
  cpSync(saved, standalone, { recursive: true });
}
const data = readFileSync(archive);
const checksum = createHash('sha256').update(data).digest('hex');

let latest = NEW;
const server = createServer((request, response) => {
  const path = request.url ?? '';
  if (path === '/latest') response.writeHead(302, { location: `/tag/v${latest}` }).end();
  else if (path.endsWith('/SHA256SUMS')) response.end(`${checksum}  ${archiveName}\n`);
  else if (path.endsWith(`/${archiveName}`)) response.end(data);
  else response.writeHead(404).end();
});
await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
const { port } = server.address() as AddressInfo;

async function macaron(...args: string[]) {
  const child = spawn(file, args, {
    env: {
      ...process.env,
      MACARON_CONFIG_DIR: join(work, 'config'),
      MACARON_RELEASES_URL: `http://127.0.0.1:${port}`,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (text: string) => {
    output += text;
  });
  await new Promise((done) => child.once('close', done));
  return output;
}

function expect(what: string, actual: unknown, wanted: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    throw new Error(`${what}: expected ${JSON.stringify(wanted)}, and got ${JSON.stringify(actual)}`);
  }
  console.log(`ok  ${what}`);
}

try {
  const files = () => readdirSync(join(work, 'bin')).sort();
  const check = JSON.parse(await macaron('update', '--check', '--json'));
  expect('finds a newer version', [check.latest, check.available, check.updated], [NEW, true, false]);
  expect('knows how it was installed', check.installation.kind, 'standalone');

  latest = '99.0.1';
  const refused = JSON.parse(await macaron('update', '--json'));
  expect('refuses what is another version', refused.error?.code, 'TOOL_FAILED');
  expect('changes nothing then', [(await macaron('--version')).trim(), files()], [VERSION, [name]]);

  latest = NEW;
  const { success, updated } = JSON.parse(await macaron('update', '--json'));
  expect('updates', [success, updated], [true, true]);
  expect('is the new version', (await macaron('--version')).trim(), NEW);
  // Windows does not let go of the old one while that still runs.
  expect('leaves nothing behind', files(), windows ? [name, 'macaron.old.exe'] : [name]);
  const again = JSON.parse(await macaron('update', '--json'));
  expect('has nothing to do after that', [again.success, again.updated], [true, false]);
} finally {
  server.closeAllConnections();
  server.close();
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
