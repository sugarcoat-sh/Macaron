import { describe, expect, it } from 'vitest';
import { answer, complete, splitLine } from '../../src/completion.ts';
import { detectShell } from '../../src/shells.ts';

const environment = {
  env: {},
  streams: { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr },
};
const values = async (...words: string[]) =>
  (await complete(words, environment)).values.map((entry) => entry.value);

describe('completion', () => {
  it('follows commands, groups and shortcuts', async () => {
    expect(await values('em')).toEqual(['emulator', 'emulators']);
    expect(await values('emulator', 'snapshot', '')).toEqual(['list', 'save', 'load', 'delete']);
    expect(await values('emulator', '--json', 'st')).toEqual(['start', 'stop']);
    // A command that is a group as well.
    expect(await complete(['sign', ''], environment)).toMatchObject({
      values: [{ value: 'info' }, { value: 'verify' }],
      files: true,
    });
    expect(await values('screenshot', '--dev')).toEqual(['--device']);
    expect(await values('nonsense', '')).toEqual([]);
  });

  it('offers the options that a command has and that are not there yet', async () => {
    expect(await values('emulator', 'list', '--')).not.toContain('--device');
    expect(await values('app', 'uninstall', 'com.example', '--')).toContain('--yes');
    expect(await values('app', 'list', '--')).not.toContain('--yes');
    expect(await values('build', '--release', '--re')).toEqual([]);
    expect(await values('build', '--variant', '--re')).toEqual(['--release']);
    // Nothing else can follow, so there is no need to type a dash first.
    expect(await values('emulator', 'list', '')).toContain('--json');
  });

  it('offers values', async () => {
    expect(await values('build', '--format', '')).toEqual(['apk', 'aab']);
    expect(await values('build', '--format=a')).toEqual(['--format=apk', '--format=aab']);
    expect(await values('build', '--format', 'aab', '--deb')).toEqual(['--debug']);
    expect(await complete(['app', 'install', 'x'], environment)).toEqual({ values: [], files: true });
    expect(await complete(['raw', 'adb', '--', ''], environment)).toEqual({ values: [], files: true });
    expect(await values('--timeout', '')).toEqual([]);
  });

  it('reads command lines like a shell', () => {
    expect(splitLine('macaron  app ')).toEqual({ words: ['macaron', 'app', ''], quoted: false });
    expect(splitLine(`a 'b c' d\\ e "f g`)).toEqual({ words: ['a', 'b c', 'd e', 'f g'], quoted: true });
  });

  it('replaces only what the shell considers the current word', async () => {
    const bash = async (line: string) => answer(['bash', line], environment);
    expect(await bash('macaron build --format=a')).toBe('apk\t\naab\t\n');
    expect(await bash('macaron build --form')).toMatch(/^--format\t/);
    const env = { MACARON_COMPLETE_LINE: 'macaron emulator snap' };
    expect(await answer(['powershell'], { ...environment, env })).toMatch(/^snapshot\t.+\n$/);
  });

  it.each([
    [{ SHELL: '/bin/zsh' }, 'darwin', 'zsh'],
    [{ SHELL: '/usr/local/bin/pwsh' }, 'linux', 'powershell'],
    [{ SHELL: 'C:\\Program Files\\Git\\bin\\bash.exe' }, 'win32', 'bash'],
    [{}, 'win32', 'powershell'],
    [{ SHELL: '/bin/tcsh' }, 'linux', undefined],
  ] as const)('tells which shell is used: %j', (env, platform, shell) => {
    expect(detectShell(env, platform)).toBe(shell);
  });
});
