import { z } from 'zod';
import type { AnyCommand } from './define.ts';
import { DEVICE_OPTION, GLOBAL_OPTIONS, parametersOf } from './options.ts';

/** Bumped only for changes that would break existing consumers. Additions do not count. */
export const SCHEMA_VERSION = 1;

const strip = (schema: Record<string, unknown>) => {
  const { $schema: _, ...rest } = schema;
  return rest;
};

/** Machine-readable description of a command, generated from its definition. */
export function describeCommand(command: AnyCommand): Record<string, unknown> {
  const parameters = parametersOf(command);
  return {
    name: command.path.join(' '),
    aliases: [...(command.aliases ?? [])],
    summary: command.summary,
    description: command.description ?? null,
    changesState: command.plan !== undefined,
    destructive: command.destructive ?? false,
    streams: command.stream !== undefined,
    arguments: parameters
      .filter((parameter) => parameter.positional)
      .map(({ name, required, kind, description, schema }) => ({
        name,
        required,
        repeatable: kind === 'list',
        description,
        schema,
      })),
    options: [
      ...parameters
        .filter((parameter) => !parameter.positional)
        .map((parameter) => ({
          flag: parameter.flag,
          name: parameter.name,
          required: parameter.required,
          description: parameter.description,
          default: parameter.default ?? null,
          schema: parameter.schema,
        })),
      ...(command.usesDevice
        ? [
            {
              flag: DEVICE_OPTION.flag,
              name: 'device',
              required: false,
              description: DEVICE_OPTION.description,
              default: null,
              schema: { type: 'string' },
            },
          ]
        : []),
    ],
    input: strip(z.toJSONSchema(command.input, { io: 'input' })),
    output: command.run ? strip(z.toJSONSchema(command.output.extend({ success: z.literal(true) }))) : null,
    event: command.event ? strip(z.toJSONSchema(command.event)) : null,
    errors: [...(command.errors ?? [])],
    examples: command.examples.map((example) => ({ ...example })),
  };
}

export function describeGlobalOptions() {
  return GLOBAL_OPTIONS.map(({ flag, value, description }) => ({ flag, value, description }));
}
