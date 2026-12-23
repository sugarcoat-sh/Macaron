import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { APP, FakeSdk, phone } from './fake-sdk.ts';

afterAll(() => FakeSdk.cleanUp());

const has = (shell: string) => spawnSync(shell, ['-c', 'exit 0']).status === 0;
const suite = describe.skipIf(process.platform === 'win32').concurrent;

/** Puts a `macaron` on PATH that completes for real, but only notes down what else it is asked to do. */
function withMacaron(sdk: FakeSdk): string {
  const bin = join(sdk.home, 'bin');
  mkdirSync(bin);
  const [program = '', ...args] = sdk.command;
  const command = [program, ...args].map((part) => `'${part}'`).join(' ');
  const file = join(bin, 'macaron');
  writeFileSync(
    file,
    `#!/bin/sh\nif [ "$1" = __complete ]; then exec ${command} "$@"; fi\nprintf '%s\\n' "$@" > '${sdk.home}/ran'\n`,
  );
  chmodSync(file, 0o755);
  sdk.env.PATH = `${bin}:${process.env.PATH}`;
  return join(sdk.home, 'ran');
}

/** Types into an interactive shell. zsh comes with what that takes, for other shells too. */
const TYPE = `
zmodload zsh/zpty
zpty -b shell "$@"
zpty -w shell "PS1='> '"
sleep 1
zpty -n -w shell "$KEYS"
for try in {1..100}; do
  zpty -r -t shell output && print -rn -- "$output"
  [[ -s $HOME/ran ]] && exit
  sleep 0.1
done
`;

suite('tab completion', () => {
  it('knows devices, apps and emulators', async () => {
    const sdk = new FakeSdk({ devices: [phone({ serial: 'A' }), phone({ serial: 'B' })] });
    const complete = async (...words: string[]) =>
      (await sdk.run(['__complete', 'fish', ...words])).stdout.split('\n').filter(Boolean);
    expect(await complete('app', 'list', '--device', '')).toEqual([
      'A\tAcme Fake Phone',
      'B\tAcme Fake Phone',
    ]);
    expect(await complete('app', 'launch', '--device', 'B', '')).toContain(`${APP}\t`);
    expect(await complete('logs', '--device=B', '--app', 'com.')).toEqual(['com.other\t']);
    // Which of the two is meant is not clear, and this is no moment to ask.
    expect(await complete('app', 'launch', '')).toEqual([]);
  });

  it.runIf(has('zsh')).each(['zsh', 'bash'])('completes what is typed in %s', async (shell) => {
    const sdk = new FakeSdk({ devices: [phone()] });
    const ran = withMacaron(sdk);
    sdk.env.SHELL = `/bin/${shell}`;
    expect((await sdk.run(['completion', 'install', '--json'])).json).toMatchObject({ success: true, shell });
    const { json } = await sdk.run(['completion', 'install', '--json']);
    const { startup, script } = json as unknown as { startup: string; script: string };
    // Installing it twice leaves one line.
    expect(readFileSync(startup, 'utf8').split(script)).toHaveLength(3);
    const interactive = shell === 'zsh' ? ['zsh', '-i'] : ['bash', '--rcfile', startup, '-i'];
    const env = { ...sdk.env, KEYS: 'macaron app launch sh.\t\n', TERM: 'dumb', ZDOTDIR: sdk.home };
    const screen = execFileSync('zsh', ['-f', '-c', TYPE, 'type', ...interactive], { env, encoding: 'utf8' });
    expect(existsSync(ran), screen).toBe(true);
    expect(readFileSync(ran, 'utf8').split('\n')).toEqual(['app', 'launch', APP, '']);
  });

  it.runIf(has('fish'))('completes in fish', async () => {
    const sdk = new FakeSdk({ devices: [phone()] });
    withMacaron(sdk);
    const { json } = await sdk.run(['completion', 'install', 'fish', '--json']);
    expect(json).toMatchObject({
      startup: null,
      script: join(sdk.home, '.config/fish/completions/macaron.fish'),
    });
    const complete = (line: string) =>
      execFileSync('fish', ['-c', 'complete -C "$argv[1]"', line], { env: sdk.env, encoding: 'utf8' });
    expect(complete('macaron app launch sh')).toBe(`${APP}\n`);
    expect(complete('macaron emulator snap')).toMatch(/^snapshot\t/);
  });

  it('refuses to change a PowerShell profile', async () => {
    const { json } = await new FakeSdk().run(['completion', 'install', 'powershell', '--json']);
    expect(json).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
  });
});

describe.runIf(has('pwsh'))('tab completion in PowerShell', () => {
  it('completes commands', () => {
    const sdk = new FakeSdk();
    const call = sdk.command.map((part) => `'${part}'`).join(' ');
    const script = `
      function macaron { & ${call} @args }
      macaron completion script powershell | Out-String | Invoke-Expression
      foreach ($line in 'macaron emul', 'macaron build --format ') {
        (TabExpansion2 $line $line.Length).CompletionMatches | ForEach-Object { $_.CompletionText }
      }`;
    const output = execFileSync('pwsh', ['-NoProfile', '-Command', script], { encoding: 'utf8' });
    expect(output.trim().split(/\r?\n/)).toEqual(['emulator', 'emulators', 'apk', 'aab']);
  });
});
