import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { type Macaron, MacaronError } from '@sugarcoat.sh/macaron-core';
import { z } from 'zod';
import { defineCommand } from '../define.ts';
import { completionScript, detectShell, SHELLS, type Shell, unknownShell } from '../shells.ts';

const shellField = z.enum(SHELLS);

interface Installation {
  /** The completion script. */
  script: string;
  /** The startup file that loads it, for shells that do not find it themselves. */
  startup: string | null;
}

function installationFor(shell: Shell, macaron: Macaron): Installation {
  const { env, platform } = process;
  const home = env.HOME || homedir();
  if (shell === 'fish') {
    const config = env.XDG_CONFIG_HOME || join(home, '.config');
    return { script: join(config, 'fish', 'completions', 'macaron.fish'), startup: null };
  }
  if (shell === 'powershell') {
    throw new MacaronError('INVALID_ARGUMENT', 'PowerShell profiles have to be changed by hand.', {
      suggestion:
        'Open yours with "notepad $PROFILE" and add this line:\n  macaron completion script powershell | Out-String | Invoke-Expression',
    });
  }
  return {
    script: join(dirname(macaron.config.userFile), `completion.${shell}`),
    startup:
      shell === 'zsh'
        ? join(env.ZDOTDIR || home, '.zshrc')
        : // Terminals on macOS start bash as a login shell, which does not read .bashrc.
          join(home, platform === 'darwin' ? '.bash_profile' : '.bashrc'),
  };
}

const readIfExists = (file: string) =>
  readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** Whether Tab completes commands of Macaron already, or undefined where that cannot be arranged for. */
export async function completionInstalled(
  macaron: Macaron,
): Promise<{ shell: Shell; installed: boolean } | undefined> {
  const shell = detectShell(process.env, process.platform);
  if (shell === undefined || shell === 'powershell') return undefined;
  const { script, startup } = installationFor(shell, macaron);
  const installed =
    (await readIfExists(script)) !== '' &&
    (startup === null || (await readIfExists(startup)).includes(script));
  return { shell, installed };
}

export async function installCompletion(shell: Shell, macaron: Macaron): Promise<Installation> {
  const { script, startup } = installationFor(shell, macaron);
  await mkdir(dirname(script), { recursive: true });
  await writeFile(script, completionScript(shell));
  if (startup !== null) {
    const contents = await readIfExists(startup);
    if (!contents.includes(script)) {
      const gap = contents === '' || contents.endsWith('\n') ? '' : '\n';
      const path = quote(script);
      await appendFile(startup, `${gap}\n# Tab completion for macaron\n[ -f ${path} ] && . ${path}\n`);
    }
  }
  return { script, startup };
}

export const completionInstall = defineCommand({
  path: ['completion', 'install'],
  summary: 'Complete commands with the Tab key.',
  description:
    'Completes commands and options, and names of devices, emulators, apps, keys and files. For zsh and bash, this adds a line to ' +
    'your startup file. "macaron setup" offers to do this too.',
  input: z.object({
    shell: shellField.optional().describe('Your shell. Default: the one in the SHELL variable.'),
  }),
  positionals: ['shell'],
  output: z.object({
    shell: shellField,
    script: z.string(),
    startup: z.string().nullable().describe('Startup file that loads the script, if it needs one.'),
  }),
  examples: [
    { command: 'macaron completion install', description: 'Set it up for the shell you use' },
    { command: 'macaron completion install fish', description: 'Set it up for another one' },
  ],
  plan: async ({ macaron }, { shell = detectShell(process.env, process.platform) }) => {
    if (!shell) throw unknownShell();
    const { script, startup } = installationFor(shell, macaron);
    return {
      summary: `Set up tab completion for ${shell}.`,
      effects: [`Writes ${script}`, ...(startup ? [`Adds a line to ${startup}, unless it is there`] : [])],
    };
  },
  run: async ({ macaron }, { shell = detectShell(process.env, process.platform) }) => {
    if (!shell) throw unknownShell();
    return { shell, ...(await installCompletion(shell, macaron)) };
  },
  render: ({ terminal }, { shell }) => {
    terminal.success(`Set up tab completion for ${shell}`);
    terminal.note('Open a new terminal to use it.');
  },
});

export const completionScriptCommand = defineCommand({
  path: ['completion', 'script'],
  summary: 'Print the completion script of a shell.',
  description: 'For setting up completion yourself, or in a package.',
  input: z.object({ shell: shellField.describe('The shell.') }),
  positionals: ['shell'],
  output: z.object({ script: z.string() }),
  examples: [
    { command: 'macaron completion script zsh', description: 'Print the script for zsh' },
    {
      command: 'macaron completion script powershell',
      description: 'Pipe it to "Out-String | Invoke-Expression" in your $PROFILE',
    },
  ],
  run: async (_, { shell }) => ({ script: completionScript(shell) }),
  render: ({ terminal }, { script }) => terminal.line(script.trimEnd()),
});
