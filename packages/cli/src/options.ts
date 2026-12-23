import { z } from 'zod';
import type { AnyCommand } from './define.ts';

type JsonSchema = {
  type?: string;
  enum?: string[];
  items?: JsonSchema;
  description?: string;
  default?: unknown;
  placeholder?: string;
  [key: string]: unknown;
};

/** One input field as it appears on the command line. */
export interface Parameter {
  name: string;
  positional: boolean;
  /** `--api-level`, for options. */
  flag: string | null;
  kind: 'boolean' | 'number' | 'string' | 'list';
  required: boolean;
  description: string;
  default: unknown;
  placeholder: string;
  schema: JsonSchema;
}

const kebab = (name: string) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/** Reads the command-line parameters of a command from its input schema. */
export function parametersOf(command: AnyCommand): Parameter[] {
  const schema = z.toJSONSchema(command.input, { io: 'input' }) as {
    properties?: Record<string, JsonSchema>;
    required?: string[];
  };
  const positionals: readonly string[] = command.positionals ?? [];
  const parameters = Object.entries(schema.properties ?? {}).map(([name, property]): Parameter => {
    const positional = positionals.includes(name);
    const type = property.type === 'integer' ? 'number' : property.type === 'array' ? 'list' : property.type;
    const values = property.enum ?? property.items?.enum;
    return {
      name,
      positional,
      flag: positional ? null : `--${kebab(name)}`,
      kind: type === 'boolean' || type === 'number' || type === 'list' ? type : 'string',
      required: schema.required?.includes(name) ?? false,
      description: property.description ?? '',
      default: property.default,
      placeholder:
        property.placeholder ??
        (positional ? kebab(name) : (values?.join('|') ?? (type === 'number' ? 'number' : 'value'))),
      schema: property,
    };
  });
  return parameters.sort((a, b) => {
    if (a.positional && b.positional) return positionals.indexOf(a.name) - positionals.indexOf(b.name);
    return Number(b.positional) - Number(a.positional);
  });
}

/** Options every command accepts, in the order they appear in help. */
export const GLOBAL_OPTIONS = [
  { flag: '--json', value: null, description: 'Print machine-readable JSON on stdout. Never prompts.' },
  { flag: '--non-interactive', value: null, description: 'Never prompt. Fail if something is missing.' },
  { flag: '--quiet', value: null, description: 'Print only results and errors.' },
  {
    flag: '--verbose',
    value: null,
    description: 'Include error codes and details. With --json, progress on stderr.',
  },
  { flag: '--timeout', value: 'duration', description: 'Give up after this long, such as 90s or 5m.' },
  { flag: '--yes', value: null, description: 'Confirm destructive operations and accept defaults.' },
  { flag: '--dry-run', value: null, description: 'Show what would change without changing it.' },
] as const;

export const DEVICE_OPTION = {
  flag: '--device',
  value: 'device',
  description: 'Device to use: alias, id, emulator name or model.',
} as const;
