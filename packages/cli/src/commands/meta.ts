import { ERROR_CODES, MacaronError, SDK_TOOLS } from '@sugarcoat.sh/macaron-core';
import { z } from 'zod';
import { defineCommand } from '../define.ts';
import { EXIT_CODES, exitCodeFor } from '../exit-codes.ts';
import { describeCommand, describeGlobalOptions, SCHEMA_VERSION } from '../schema.ts';
import { COMMANDS } from './index.ts';

export const raw = defineCommand({
  path: ['raw'],
  summary: 'Run an Android SDK tool directly.',
  description:
    'Finds the tool in the SDK and passes everything after its name on unchanged. Output, input and the exit code are those of the tool. ' +
    'Nothing is checked, and options such as --json and --device have no effect on it.',
  input: z.object({
    tool: z
      .enum(SDK_TOOLS)
      .describe(`Tool to run: ${SDK_TOOLS.join(', ')}.`)
      .meta({ placeholder: 'tool' }),
    args: z.array(z.string()).optional().describe('Arguments for the tool.'),
  }),
  positionals: ['tool', 'args'],
  passThrough: true,
  output: z.object({}),
  errors: ['SDK_NOT_FOUND', 'TOOL_NOT_FOUND'],
  examples: [
    { command: 'macaron raw adb -- devices -l', description: 'Run adb' },
    { command: 'macaron raw emulator -- -help', description: "Read the emulator's own help" },
  ],
  attach: async ({ macaron, signal }, { tool, args = [] }) =>
    // The separator is for Macaron. A second one would be meant for the tool.
    macaron.sdk.attach(tool, args[0] === '--' ? args.slice(1) : args, { signal }),
});

export const schema = defineCommand({
  path: ['schema'],
  summary: 'Print machine-readable descriptions of commands.',
  description:
    'Without arguments, describes every command, the exit codes and the error codes. The output is always JSON.',
  input: z.object({
    command: z
      .array(z.string())
      .optional()
      .describe('Command to describe, such as: emulator start')
      .meta({ placeholder: 'command' }),
  }),
  positionals: ['command'],
  output: z.object({
    schemaVersion: z.number(),
    commands: z.array(z.record(z.string(), z.unknown())),
    globalOptions: z.array(z.record(z.string(), z.unknown())),
    exitCodes: z.record(z.string(), z.string()),
    errorCodes: z.record(z.string(), z.number()).describe('Exit code for each error code.'),
  }),
  examples: [
    { command: 'macaron schema', description: 'Describe everything' },
    { command: 'macaron schema emulator start', description: 'Describe one command' },
  ],
  run: async (_, { command }) => {
    const wanted = command?.join(' ');
    const matches =
      wanted === undefined
        ? COMMANDS
        : COMMANDS.filter((entry) => {
            const name = entry.path.join(' ');
            return name === wanted || name.startsWith(`${wanted} `) || entry.aliases?.includes(wanted);
          });
    if (matches.length === 0) {
      throw new MacaronError('INVALID_ARGUMENT', `There is no command "${wanted}".`, {
        suggestion: 'Run "macaron schema" to see all of them.',
      });
    }
    return {
      schemaVersion: SCHEMA_VERSION,
      commands: matches.map(describeCommand),
      globalOptions: describeGlobalOptions(),
      exitCodes: { ...EXIT_CODES },
      errorCodes: Object.fromEntries(ERROR_CODES.map((code) => [code, exitCodeFor(code)])),
    };
  },
  render: ({ terminal }, result) => terminal.line(JSON.stringify(result, null, 2)),
});
