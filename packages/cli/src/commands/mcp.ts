import { z } from 'zod';
import { defineCommand } from '../define.ts';

/** What an agent may do only if the person who starts the server says so. */
export const PERMISSIONS = {
  destructive: 'delete apps, their data, files, emulators and SDK packages',
  shell: 'run any command on a device',
  licenses: 'install SDK packages, for which you accept the Android SDK licence agreement',
  signing: 'sign with keys other than the debug key',
  publishing: 'release apps to users through Google Play',
} as const;

export type Permission = keyof typeof PERMISSIONS;
const names = Object.keys(PERMISSIONS) as [Permission, ...Permission[]];

export const mcp = defineCommand({
  path: ['mcp'],
  summary: 'Let a coding agent use Macaron, through the Model Context Protocol.',
  description:
    'Coding agents start this themselves and talk to it through stdin and stdout, so add it to the configuration of yours. ' +
    `They cannot do everything unless you allow it: ${names.map((name) => `"${name}" lets them ${PERMISSIONS[name]}`).join(', ')}. ` +
    'With --device, they use that device unless they name another.',
  input: z.object({
    allow: z
      .array(z.enum(names))
      .optional()
      .describe('What the agent may do on top of building, running and testing apps.')
      .meta({ placeholder: 'permission' }),
  }),
  output: z.object({}),
  usesDevice: true,
  errors: ['INVALID_ARGUMENT'],
  examples: [
    { command: 'macaron mcp', description: 'What to put in the configuration of an agent' },
    { command: 'macaron mcp --allow destructive shell', description: 'Allow more' },
  ],
  attach: async (context, { allow = [] }) => {
    // Loaded only here, so that no other command waits for it.
    const { serve } = await import('../mcp.ts');
    await serve(context, new Set(allow));
    return 0;
  },
});
