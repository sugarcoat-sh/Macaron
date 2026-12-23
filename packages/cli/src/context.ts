import { type Device, type Macaron, MacaronError } from '@sugarcoat.sh/macaron-core';
import type { AnyCommand, CommandContext } from './define.ts';
import { type Parameter, parametersOf } from './options.ts';
import type { Prompts } from './prompts.ts';

function label(parameter: Parameter): string {
  return parameter.flag ?? `<${parameter.placeholder}>`;
}

/** Fills in missing values by asking, then validates the result against the command's schema. */
export async function resolveInput(
  command: AnyCommand,
  given: Record<string, unknown>,
  context: CommandContext,
) {
  const parameters = parametersOf(command);
  const input = { ...given };
  for (const parameter of parameters) {
    const ask = command.prompt?.[parameter.name];
    if (input[parameter.name] !== undefined || !ask || !context.prompts) continue;
    // --yes accepts defaults, so only values without one are still asked for.
    if (context.options.yes && !parameter.required) continue;
    const answer = await ask(context, input);
    if (answer !== undefined) input[parameter.name] = answer;
  }
  if (command.refine && context.prompts && !context.options.yes) {
    Object.assign(input, await command.refine(context, input));
  }
  const missing = parameters.filter((parameter) => parameter.required && input[parameter.name] === undefined);
  if (missing.length > 0) {
    throw new MacaronError('MISSING_ARGUMENT', `Missing ${missing.map(label).join(', ')}.`, {
      suggestion: `Example: ${command.examples[0].command}`,
      details: { missing: missing.map((parameter) => parameter.name) },
    });
  }
  const parsed = command.input.safeParse(input);
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.map((issue) => {
    const parameter = parameters.find((entry) => entry.name === issue.path[0]);
    return `${parameter ? label(parameter) : issue.path.join('.')}: ${issue.message}`;
  });
  throw new MacaronError('INVALID_ARGUMENT', problems.join('\n'), {
    suggestion: `See "macaron ${command.path.join(' ')} --help".`,
  });
}

async function selectDevice(
  macaron: Macaron,
  reference: string | undefined,
  prompts: Prompts | undefined,
  signal: AbortSignal,
): Promise<Device> {
  try {
    return await macaron.devices.select(reference, { signal });
  } catch (error) {
    const ambiguous = error instanceof MacaronError && error.code === 'MULTIPLE_DEVICES';
    if (!ambiguous || !prompts || reference !== undefined) throw error;
    const devices = await macaron.devices.list({ signal });
    const id = await prompts.select(
      'Which device?',
      devices.map((device) => ({
        value: device.id,
        label: device.name,
        hint: `${device.id}, ${device.status}`,
      })),
    );
    return macaron.devices.get(id, { signal });
  }
}

/**
 * Completes the context a command runs in. `devicePrompts` asks which device to use when that is not clear, and
 * without it, that is an error.
 */
export function createContext(
  base: Omit<CommandContext, 'device' | 'invoke'>,
  devicePrompts?: Prompts,
): CommandContext {
  let selected: Promise<Device> | undefined;
  const context: CommandContext = {
    ...base,
    device: () => {
      // Kept, so that a command never asks twice and never changes target halfway.
      selected ??= selectDevice(base.macaron, base.options.device, devicePrompts, base.signal);
      return selected;
    },
    invoke: async (other, input) => {
      if (!other.run) throw new Error(`${other.path.join(' ')} cannot be used by another command.`);
      return other.run(context, await resolveInput(other, input, context));
    },
  };
  return context;
}
