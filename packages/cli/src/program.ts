import {
  type Device,
  Macaron,
  MacaronError,
  type MacaronErrorCode,
  parseDuration,
} from '@sugarcoat.sh/macaron-core';
import { Command as Commander, CommanderError, Option } from 'commander';
import { COMMANDS, GROUPS } from './commands/index.ts';
import type { AnyCommand, CommandContext, Example, GlobalOptions } from './define.ts';
import { exitCodeFor } from './exit-codes.ts';
import { DEVICE_OPTION, GLOBAL_OPTIONS, type Parameter, parametersOf } from './options.ts';
import { Prompts } from './prompts.ts';
import { type Streams, Terminal } from './terminal.ts';
import { VERSION } from './version.ts';

const ALIASES_HEADING = 'Shortcuts:';

/** Turns a raw option string into the type its schema expects, leaving bad input for validation to report. */
function coerce(parameter: Parameter, value: unknown): unknown {
  if (parameter.kind !== 'number' || typeof value !== 'string' || value.trim() === '') return value;
  const number = Number(value);
  return Number.isNaN(number) ? value : number;
}

function readGlobals(raw: Record<string, unknown>): GlobalOptions {
  let timeout: number | undefined;
  if (typeof raw.timeout === 'string') {
    timeout = parseDuration(raw.timeout);
    if (!timeout) {
      throw new MacaronError('INVALID_ARGUMENT', `"${raw.timeout}" is not a valid duration.`, {
        suggestion: 'Use a number with a unit, such as 90s, 5m or 1h.',
      });
    }
  }
  return {
    json: raw.json === true,
    nonInteractive: raw.nonInteractive === true,
    quiet: raw.quiet === true,
    verbose: raw.verbose === true,
    yes: raw.yes === true,
    dryRun: raw.dryRun === true,
    device: typeof raw.device === 'string' ? raw.device : undefined,
    timeout,
  };
}

function label(parameter: Parameter): string {
  return parameter.flag ?? `<${parameter.placeholder}>`;
}

/** Fills in missing values by asking, then validates the result against the command's schema. */
async function resolveInput(command: AnyCommand, given: Record<string, unknown>, context: CommandContext) {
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

async function confirmDestructive(
  command: AnyCommand,
  input: Record<string, unknown>,
  context: CommandContext,
) {
  if (!command.destructive || context.options.yes || !command.plan) return;
  const plan = await command.plan(context, input);
  if (!context.prompts) {
    throw new MacaronError('CONFIRMATION_REQUIRED', `${plan.summary} This needs confirmation.`, {
      suggestion: 'Pass --yes to confirm, or --dry-run to preview.',
      details: { plan },
    });
  }
  const effects = plan.effects.map((effect) => `\n  - ${effect}`).join('');
  if (!(await context.prompts.confirm(`${plan.summary}${effects}\nContinue?`))) {
    throw new MacaronError('OPERATION_CANCELLED', 'Cancelled. Nothing was changed.');
  }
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

export interface RunOptions {
  streams?: Streams;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

/** Runs one command from start to finish and returns the exit code. */
async function execute(
  command: AnyCommand,
  given: Record<string, unknown>,
  options: GlobalOptions,
  environment: Required<Pick<RunOptions, 'streams' | 'env'>> & { signal: AbortSignal },
): Promise<number> {
  const { streams, env } = environment;
  const terminal = new Terminal(streams, options);
  const controller = new AbortController();
  const signal = AbortSignal.any([environment.signal, controller.signal]);
  const interactive =
    !options.json &&
    !options.nonInteractive &&
    !env.CI &&
    Boolean(streams.stdin.isTTY && streams.stderr.isTTY);
  const prompts = interactive ? new Prompts(streams, signal) : undefined;
  const macaron = new Macaron({ host: { env } });
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  if (options.timeout !== undefined && !command.handlesTimeout) {
    const { timeout } = options;
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new MacaronError('OPERATION_TIMEOUT', `Gave up after ${timeout / 1000}s.`));
    }, timeout);
  }

  let selected: Promise<Device> | undefined;
  const context: CommandContext = {
    macaron,
    signal,
    options,
    terminal,
    prompts,
    onProgress: (event) => terminal.progress(event),
    device: () => {
      // Kept, so that a command never asks twice and never changes target halfway.
      selected ??= selectDevice(macaron, options.device, prompts, signal);
      return selected;
    },
    invoke: async (other, input) => {
      if (!other.run) throw new Error(`${other.path.join(' ')} cannot be used by another command.`);
      return other.run(context, await resolveInput(other, input, context));
    },
  };

  let streaming = false;
  try {
    const input = await resolveInput(command, given, context);
    if (options.dryRun && command.plan) {
      const plan = await command.plan(context, input);
      if (options.json) terminal.json({ success: true, dryRun: true, plan });
      else terminal.plan(plan);
      return 0;
    }
    await confirmDestructive(command, input, context);

    if (command.attach && !(options.json && command.run)) {
      if (options.json) {
        throw new MacaronError(
          'INVALID_ARGUMENT',
          'This command passes output through unchanged and has no JSON form.',
        );
      }
      return await command.attach(context, input);
    }
    if (command.stream && (command.streams?.(input) ?? true)) {
      streaming = true;
      for await (const event of command.stream(context, input)) {
        terminal.endProgress();
        if (options.json) terminal.json(event);
        else command.renderEvent?.(context, event);
        if (streams.stdout.writableNeedDrain) {
          await new Promise((resolve) => streams.stdout.once('drain', resolve));
        }
      }
      if (options.json) terminal.json({ type: 'end', success: true });
      return 0;
    }
    if (!command.run) throw new Error(`${command.path.join(' ')} has no implementation.`);
    const result = await command.run(context, input);
    terminal.endProgress();
    if (options.json) terminal.json({ success: true, ...(result as object) });
    else command.render?.(context, result);
    return 0;
  } catch (thrown) {
    terminal.endProgress();
    const error = MacaronError.from(thrown);
    if (streaming) {
      // For a stream, --timeout says how long to listen, so reaching it is not a failure.
      if (timedOut) {
        if (options.json) terminal.json({ type: 'end', success: true });
        return 0;
      }
      if (options.json) terminal.json({ type: 'error', success: false, error });
      else if (error.code !== 'OPERATION_CANCELLED') terminal.error(error);
      return exitCodeFor(error.code);
    }
    terminal.error(error);
    return exitCodeFor(error.code);
  } finally {
    clearTimeout(timer);
  }
}

function addGlobalOptions(target: Commander, command?: AnyCommand, hidden = false): void {
  target.optionsGroup('Global options:');
  if (command?.usesDevice)
    target.option(`${DEVICE_OPTION.flag} <${DEVICE_OPTION.value}>`, DEVICE_OPTION.description);
  for (const { flag, value, description } of GLOBAL_OPTIONS) {
    const option = new Option(value ? `${flag} <${value}>` : flag, description);
    // Accepted everywhere so scripts can always pass them, but only advertised where they matter.
    if (hidden || (flag === '--dry-run' && command && !command.plan)) option.hideHelp();
    if (flag === '--yes' && command && !command.destructive && !command.prompt) option.hideHelp();
    target.addOption(option);
  }
}

function formatExamples(examples: readonly Example[]): string {
  const width = Math.max(...examples.map((example) => example.command.length));
  return examples.map(({ command, description }) => `  ${command.padEnd(width)}  ${description}`).join('\n');
}

function helpText(command: AnyCommand): string {
  const aliases = command.aliases?.length
    ? `\nShortcut: ${command.aliases.map((name) => `macaron ${name}`).join(', ')}\n`
    : '';
  return `${aliases}\nExamples:\n${formatExamples(command.examples)}`;
}

function register(
  parent: Commander,
  name: string,
  command: AnyCommand,
  onRun: (
    command: AnyCommand,
    input: Record<string, unknown>,
    options: Record<string, unknown>,
  ) => Promise<void>,
  heading?: string,
): Commander {
  const target = parent.command(name).summary(command.summary);
  target.description(command.description ? `${command.summary}\n\n${command.description}` : command.summary);
  if (heading) target.helpGroup(heading);
  const parameters = parametersOf(command);
  target.optionsGroup('Options:');
  for (const parameter of parameters) {
    const suffix = parameter.kind === 'list' ? '...' : '';
    if (parameter.positional) {
      // Always optional for Commander: a missing one is asked for, or reported as MISSING_ARGUMENT.
      target.argument(`[${parameter.placeholder}${suffix}]`, parameter.description);
      continue;
    }
    const value = parameter.kind === 'boolean' ? '' : ` <${parameter.placeholder}${suffix}>`;
    const fallback =
      parameter.default === undefined || parameter.default === false
        ? ''
        : ` (default: ${String(parameter.default)})`;
    target.option(`${parameter.flag}${value}`, `${parameter.description}${fallback}`);
  }
  addGlobalOptions(target, command);
  target.addHelpText('after', helpText(command));
  if (command.passThrough) target.passThroughOptions();
  target.action(async () => {
    const options = target.optsWithGlobals<Record<string, unknown>>();
    const input: Record<string, unknown> = {};
    const positionals = parameters.filter((parameter) => parameter.positional);
    for (const [index, parameter] of positionals.entries()) {
      const value: unknown = target.processedArgs[index];
      if (value !== undefined && !(Array.isArray(value) && value.length === 0))
        input[parameter.name] = coerce(parameter, value);
    }
    for (const parameter of parameters) {
      if (!parameter.positional)
        input[parameter.name] = coerce(parameter, target.getOptionValue(parameter.name));
    }
    await onRun(command, input, options);
  });
  return target;
}

/** Builds the Commander program. `onRun` receives the command that was chosen. */
export function createProgram(
  onRun: (
    command: AnyCommand,
    input: Record<string, unknown>,
    options: Record<string, unknown>,
  ) => Promise<void>,
): Commander {
  const program = new Commander('macaron')
    .description('One interface for Android devices, emulators, apps and logs.')
    .enablePositionalOptions()
    .showSuggestionAfterError()
    .helpCommand(false)
    .configureHelp({
      subcommandTerm: (command) =>
        [command.name(), command.usage().replace(/\[options\] ?/, '')]
          .join(' ')
          .replace('[command]', '')
          .trimEnd(),
    })
    .helpOption('-h, --help', 'Show help.');
  program.version(VERSION, '--version', 'Print the version.');
  addGlobalOptions(program);
  const groups = new Map<string, Commander>();
  /** The Commander command for a group such as `emulator snapshot`, created along with its parents. */
  const groupFor = (path: readonly string[]): Commander => {
    if (path.length === 0) return program;
    const name = path.join(' ');
    const existing = groups.get(name);
    if (existing) return existing;
    const description = GROUPS[name];
    if (description === undefined) throw new Error(`Command group "${name}" has no description.`);
    const group = groupFor(path.slice(0, -1))
      .command(path.at(-1) ?? '')
      .description(description)
      .helpCommand(false);
    if (path.length === 1) group.helpGroup('Commands:');
    group.enablePositionalOptions();
    addGlobalOptions(group, undefined, true);
    const members = COMMANDS.filter((entry) => entry.path.slice(0, path.length).join(' ') === name);
    group.addHelpText('after', `\nExamples:\n${formatExamples(members.map((entry) => entry.examples[0]))}`);
    groups.set(name, group);
    return group;
  };
  for (const command of COMMANDS) {
    const parents = command.path.slice(0, -1);
    const heading = parents.length === 0 ? 'Commands:' : undefined;
    const target = register(groupFor(parents), command.path.at(-1) ?? '', command, onRun, heading);
    // Some commands are groups as well: "sign app.apk" and "sign verify app.apk".
    if (
      COMMANDS.some((entry) => entry !== command && command.path.every((part, at) => entry.path[at] === part))
    )
      groups.set(command.path.join(' '), target.enablePositionalOptions());
  }
  for (const command of COMMANDS) {
    for (const alias of command.aliases ?? []) register(program, alias, command, onRun, ALIASES_HEADING);
  }
  program.addHelpText(
    'after',
    '\nRun "macaron <command> --help" for details and examples, or "macaron doctor" to check your setup.',
  );
  return program;
}

/** Whether --json was passed, for errors raised before options have been parsed. */
function wantsJson(argv: readonly string[]): boolean {
  const end = argv.indexOf('--');
  return (end === -1 ? argv : argv.slice(0, end)).includes('--json');
}

/** Parses arguments, runs the command and returns the exit code. */
export async function main(argv: readonly string[], options: RunOptions = {}): Promise<number> {
  const streams = options.streams ?? { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr };
  const env = options.env ?? process.env;
  const signal = options.signal ?? new AbortController().signal;
  let exitCode = 0;
  const program = createProgram(async (command, input, raw) => {
    exitCode = await execute(command, input, readGlobals(raw), { streams, env, signal });
  });
  const json = wantsJson(argv);
  const configure = (command: Commander) => {
    command.exitOverride();
    command.configureOutput({
      writeOut: (text) => streams.stdout.write(text),
      writeErr: (text) => {
        if (!json) streams.stderr.write(text);
      },
      outputError: () => {},
    });
    for (const child of command.commands) configure(child);
  };
  configure(program);
  try {
    await program.parseAsync(argv, { from: 'user' });
    return exitCode;
  } catch (error) {
    const terminal = new Terminal(streams, { json, quiet: false, verbose: false });
    if (error instanceof CommanderError) {
      if (error.exitCode === 0) return 0;
      // A group without a subcommand, such as `macaron emulator`, prints its help.
      if (error.code === 'commander.help' && !json) return 2;
      const code: MacaronErrorCode =
        error.code === 'commander.help' ? 'MISSING_ARGUMENT' : 'INVALID_ARGUMENT';
      const message =
        error.code === 'commander.help' ? 'No command was given.' : error.message.replace(/^error: /, '');
      const [first = '', ...rest] = message.split('\n');
      const text = first.charAt(0).toUpperCase() + first.slice(1);
      const failure = new MacaronError(code, /[.?!)]$/.test(text) ? text : `${text}.`, {
        suggestion:
          rest.join(' ').replace(/^\((.*)\)$/, '$1') || 'Run "macaron --help" to see available commands.',
      });
      terminal.error(failure);
      return exitCodeFor(code);
    }
    const failure = MacaronError.from(error);
    terminal.error(failure);
    return exitCodeFor(failure.code);
  }
}
