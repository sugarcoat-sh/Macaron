import { type Installation, installationSchema, isNewer, type Macaron } from '@sugarcoat.sh/macaron-core';
import { z } from 'zod';
import { type CommandContext, defineCommand } from '../define.ts';
import { thisProgram } from '../self.ts';

interface Found {
  installation: Installation;
  latest: string;
  available: boolean;
}

async function look({ macaron, signal }: Pick<CommandContext, 'macaron' | 'signal'>): Promise<Found> {
  const program = thisProgram();
  const installation = await macaron.updates.installation(program);
  const latest = await macaron.updates.latest(installation, { signal });
  return { installation, latest, available: isNewer(latest, program.version) };
}

export const update = defineCommand({
  path: ['update'],
  summary: 'Update Macaron itself.',
  description:
    'Replaces this command with the newest version, after comparing the download with its published checksum. A global npm installation is updated with npm. ' +
    'With Homebrew, use "brew upgrade macaron". For the SDK, see "macaron sdk update". ' +
    'Interactive commands mention a new version once a day. To turn that off: macaron config set updates.check false',
  input: z.object({
    check: z.boolean().optional().describe('Only tell whether there is a newer version.'),
  }),
  output: z.object({
    version: z.string().describe('The one that ran this command.'),
    latest: z.string(),
    available: z.boolean().describe('Whether the latest is newer than the one that ran this command.'),
    updated: z.boolean(),
    installation: installationSchema,
  }),
  errors: ['DOWNLOAD_FAILED', 'CHECKSUM_MISMATCH', 'UPDATE_NOT_POSSIBLE', 'FILE_WRITE_FAILED', 'TOOL_FAILED'],
  examples: [
    { command: 'macaron update', description: 'Get the newest version' },
    { command: 'macaron update --check', description: 'Only look' },
  ],
  plan: async (context) => {
    const { version } = thisProgram();
    const { installation, latest, available } = await look(context);
    if (!available) return { summary: `macaron ${version} is the newest version.`, effects: [] };
    return {
      summary: `Update macaron from ${version} to ${latest}.`,
      effects: [`Replaces ${installation.file}`],
    };
  },
  run: async (context, { check = false }) => {
    const { macaron, signal, onProgress } = context;
    const { version } = thisProgram();
    const { installation, latest, available } = await look(context);
    const updated = available && !check;
    if (updated) await macaron.updates.install(installation, latest, { signal, onProgress });
    return { version, latest, available, updated, installation };
  },
  render: ({ terminal }, { version, latest, available, updated }) => {
    if (updated) terminal.success(`Updated macaron from ${version} to ${latest}.`);
    else if (available) {
      terminal.line(`macaron ${latest} is available. This is ${version}. To get it: macaron update`);
    } else terminal.success(`macaron ${version} is the newest version.`);
  },
});

/** Mentions a newer version, at most once a day. Whatever goes wrong here is no reason to bother anyone. */
export async function mentionUpdate(macaron: Macaron, note: (text: string) => void, look: () => void) {
  try {
    const program = thisProgram();
    const { kind } = await macaron.updates.installation(program);
    // The application tells about its updates itself.
    if (kind === 'application' || kind === 'source' || !(await macaron.updates.wanted())) return;
    const { version, due } = await macaron.updates.news(program);
    if (version) {
      const command = kind === 'homebrew' ? 'brew upgrade macaron' : 'macaron update';
      note(`\nmacaron ${version} is available. This is ${program.version}. To get it: ${command}`);
    }
    if (due) look();
  } catch {}
}
