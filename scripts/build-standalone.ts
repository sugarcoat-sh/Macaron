/**
 * Builds `build/standalone/macaron`, a single executable that needs no JavaScript runtime, using Node.js Single
 * Executable Applications. It is built for the platform and Node.js version running this script.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { formatNotices, nodeRuntime, npmPackages } from './notices.ts';

const root = resolve(import.meta.dirname, '..');
const out = join(root, 'build/standalone');
const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';
const executable = join(out, windows ? 'macaron.exe' : 'macaron');

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const { metafile } = await build({
  entryPoints: [join(root, 'packages/cli/dist/bin.js')],
  outfile: join(out, 'macaron.cjs'),
  bundle: true,
  minify: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  metafile: true,
});
writeFileSync(
  join(out, 'THIRD-PARTY-NOTICES.txt'),
  formatNotices('macaron', [nodeRuntime(), ...npmPackages(Object.keys(metafile.inputs))]),
);
const config = join(out, 'sea.json');
writeFileSync(
  config,
  JSON.stringify({
    main: join(out, 'macaron.cjs'),
    output: join(out, 'macaron.blob'),
    disableExperimentalSEAWarning: true,
    useCodeCache: true,
  }),
);
execFileSync(process.execPath, ['--experimental-sea-config', config], { stdio: 'inherit' });
copyFileSync(process.execPath, executable);
// Changing the binary breaks its signature, and strip removes debug symbols worth about 20 MB.
if (mac) execFileSync('codesign', ['--remove-signature', executable]);
if (process.platform === 'linux') execFileSync('strip', [executable]);
const postject = join(root, 'node_modules/postject/dist/cli.js');
const arguments_ = [
  postject,
  executable,
  'NODE_SEA_BLOB',
  join(out, 'macaron.blob'),
  '--sentinel-fuse',
  'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
];
if (mac) arguments_.push('--macho-segment-name', 'NODE_SEA');
execFileSync(process.execPath, arguments_, { stdio: 'inherit' });
if (mac) {
  // Without an identity, the signature only says that the file is intact, which Apple silicon insists on.
  const identity = process.env.APPLE_SIGNING_IDENTITY || '-';
  const entitlements = join(root, 'packages/desktop/src-tauri/entitlements.plist');
  const options = ['--options', 'runtime', '--entitlements', entitlements];
  if (identity !== '-') options.push('--timestamp');
  execFileSync('codesign', ['--sign', identity, ...options, executable], { stdio: 'inherit' });
}
console.log(execFileSync(executable, ['--version'], { encoding: 'utf8' }).trim(), executable);
