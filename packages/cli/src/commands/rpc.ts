import { z } from 'zod';
import { defineCommand } from '../define.ts';

export const rpc = defineCommand({
  path: ['rpc'],
  summary: 'Serve another program over stdin and stdout.',
  description:
    'Keeps running and answers JSON-RPC requests, one per line, until stdin is closed. The desktop app uses it. ' +
    'For a script, commands with --json are simpler. For a coding agent, use "macaron mcp".',
  input: z.object({
    stdio: z.boolean().default(false).describe('Use stdin and stdout, which is the only way there is.'),
  }),
  output: z.object({}),
  examples: [{ command: 'macaron rpc --stdio', description: 'Wait for requests' }],
  attach: async (context) => {
    const { serve } = await import('../rpc.ts');
    await serve(context);
    return 0;
  },
});
