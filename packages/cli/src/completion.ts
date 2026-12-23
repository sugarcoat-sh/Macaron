import { Macaron } from '@sugarcoat.sh/macaron-core';
import { COMMANDS, GROUPS } from './commands/index.ts';
import { pickConnectedDevice } from './commands/shared.ts';
import { createContext } from './context.ts';
import type { AnyCommand, CommandContext, GlobalOptions, Suggestion } from './define.ts';
import { DEVICE_OPTION, GLOBAL_OPTIONS, type Parameter, parametersOf } from './options.ts';
import { type Choice, Prompts } from './prompts.ts';
import { type Streams, Terminal } from './terminal.ts';

/** Someone is waiting with a finger on the Tab key. */
const TIME_LIMIT_MS = 2500;

/** Placeholders of parameters that name something on this computer. The shell completes those itself. */
const FILE_PLACEHOLDERS = new Set(['file', 'path', 'local-path', 'apk', 'directory']);

export interface Completion {
  values: Suggestion[];
  /** Whether the shell should offer files. */
  files: boolean;
}

/** Thrown to get out of a prompt with the choices it would have offered. */
class Offered {
  readonly choices: readonly Choice<string>[];
  constructor(choices: readonly Choice<string>[]) {
    this.choices = choices;
  }
}

/** Stands in for the prompts of a command, to learn what there is to choose from without asking. */
class ChoiceCollector extends Prompts {
  override select<T extends string>(_: string, choices: readonly Choice<T>[]): Promise<T> {
    return Promise.reject(new Offered(choices));
  }
  override confirm(): Promise<boolean> {
    return Promise.reject(new Offered([]));
  }
  override text(): Promise<string> {
    return Promise.reject(new Offered([]));
  }
  override secret(): Promise<string> {
    return Promise.reject(new Offered([]));
  }
}

interface Flag {
  flag: string;
  description: string;
  /** Undefined for the global options, which have no definition of their own. */
  parameter?: Parameter;
  takesValue: boolean;
}

const HELP: Flag = { flag: '--help', description: 'Show help.', takesValue: false };

function flagsOf(command: AnyCommand | undefined): Flag[] {
  const own = (command ? parametersOf(command) : [])
    .filter((parameter) => parameter.flag !== null)
    .map((parameter) => ({
      flag: parameter.flag ?? '',
      description: parameter.description,
      parameter,
      takesValue: parameter.kind !== 'boolean',
    }));
  const device = command?.usesDevice ? [{ ...DEVICE_OPTION, takesValue: true }] : [];
  const shared = GLOBAL_OPTIONS.filter(
    ({ flag }) =>
      !command ||
      ((flag !== '--dry-run' || command.plan) && (flag !== '--yes' || command.destructive || command.prompt)),
  ).map(({ flag, description, value }) => ({ flag, description, takesValue: value !== null }));
  return [...own, ...device, ...shared, HELP];
}

const isPrefix = (path: readonly string[], of: readonly string[]) =>
  path.every((part, at) => of[at] === part);

const findCommand = (path: readonly string[]) =>
  COMMANDS.find((entry) => entry.path.length === path.length && isPrefix(path, entry.path));

/** The words that can follow a group of commands, or nothing at all. */
function childrenOf(path: readonly string[]): Suggestion[] {
  const children = new Map<string, string>();
  for (const command of COMMANDS) {
    const name = command.path[path.length];
    if (name === undefined || !isPrefix(path, command.path) || children.has(name)) continue;
    const child = [...path, name];
    children.set(name, findCommand(child)?.summary ?? GROUPS[child.join(' ')] ?? '');
  }
  if (path.length === 0) {
    for (const command of COMMANDS)
      for (const alias of command.aliases ?? []) children.set(alias, command.summary);
  }
  return [...children].map(([value, hint]) => ({ value, hint }));
}

async function choicesFor(
  command: AnyCommand,
  parameter: Parameter,
  context: CommandContext,
  input: Record<string, unknown>,
): Promise<Suggestion[]> {
  const suggest = command.suggest?.[parameter.name];
  if (suggest) return suggest(context, input);
  try {
    await command.prompt?.[parameter.name]?.(context, input);
    return [];
  } catch (error) {
    if (error instanceof Offered)
      return error.choices.map(({ value, label, hint }) => ({
        value,
        hint: hint ?? (label === value ? undefined : label),
      }));
    throw error;
  }
}

/** Completes the last of the words that follow `macaron`, which may be empty. */
export async function complete(
  words: readonly string[],
  environment: { env: NodeJS.ProcessEnv; streams: Streams },
): Promise<Completion> {
  const current = words.at(-1) ?? '';
  let path: readonly string[] = [];
  let command: AnyCommand | undefined;
  let flags = flagsOf(undefined);
  let pending: Flag | undefined;
  const used = new Set<string>();
  const input: Record<string, unknown> = {};
  const globals: Pick<GlobalOptions, 'device'> = {};
  const positionals: string[] = [];
  const assign = (flag: Flag, value: string) => {
    if (flag.flag === DEVICE_OPTION.flag) globals.device = value;
    if (flag.parameter) input[flag.parameter.name] = value;
  };

  for (const word of words.slice(0, -1)) {
    if (word === '--') return { values: [], files: true };
    if (word.startsWith('-')) {
      const [name = '', value] = word.split(/=(.*)/s);
      used.add(name);
      const flag = flags.find((entry) => entry.flag === name);
      pending = flag?.takesValue && value === undefined ? flag : undefined;
      if (flag && value !== undefined) assign(flag, value);
    } else if (pending) {
      assign(pending, word);
      // Options that take several values go on until the next option.
      if (pending.parameter?.kind !== 'list') pending = undefined;
    } else if (positionals.length === 0 && childrenOf(path).some((child) => child.value === word)) {
      const alias = path.length === 0 ? COMMANDS.find((entry) => entry.aliases?.includes(word)) : undefined;
      path = alias?.path ?? [...path, word];
      command = findCommand(path);
      flags = flagsOf(command);
    } else positionals.push(word);
  }

  const matching = (values: readonly Suggestion[], prefix = '') =>
    values
      .map((entry) => ({ ...entry, value: prefix + entry.value }))
      .filter((entry) => entry.value.startsWith(current));

  const valuesOf = async (flag: Flag | undefined, parameter: Parameter, prefix = ''): Promise<Completion> => {
    const { enum: options, items } = parameter.schema;
    const fixed = options ?? items?.enum;
    if (fixed)
      return {
        values: matching(
          fixed.map((value) => ({ value })),
          prefix,
        ),
        files: false,
      };
    if (!command) return { values: [], files: false };
    const signal = AbortSignal.timeout(TIME_LIMIT_MS);
    const { env, streams } = environment;
    const options_ = {
      json: false,
      nonInteractive: true,
      quiet: true,
      verbose: false,
      yes: false,
      dryRun: false,
    };
    const context = createContext({
      macaron: new Macaron({ host: { env } }),
      signal,
      options: { ...options_, ...globals },
      terminal: new Terminal({ ...streams, stdout: streams.stderr }, options_),
      prompts: new ChoiceCollector(streams, signal),
      onProgress: () => {},
    });
    const choices =
      flag?.flag === DEVICE_OPTION.flag
        ? await pickConnectedDevice(context).then(
            () => [],
            (error: unknown) => {
              if (error instanceof Offered)
                return error.choices.map(({ value, label }) => ({ value, hint: label }));
              throw error;
            },
          )
        : await choicesFor(command, parameter, context, input);
    return {
      values: matching(choices, prefix),
      files: choices.length === 0 && FILE_PLACEHOLDERS.has(parameter.placeholder),
    };
  };
  const forFlag = (flag: Flag, prefix = '') => {
    if (!flag.parameter && flag.flag !== DEVICE_OPTION.flag) return { values: [], files: false };
    const device: Parameter = {
      name: 'device',
      positional: false,
      flag: DEVICE_OPTION.flag,
      kind: 'string',
      required: false,
      description: '',
      default: undefined,
      placeholder: DEVICE_OPTION.value,
      schema: {},
    };
    return valuesOf(flag, flag.parameter ?? device, prefix);
  };

  if (pending && !current.startsWith('-')) return forFlag(pending);
  const assigned = /^(--[\w-]+)=/.exec(current);
  if (assigned) {
    const flag = flags.find((entry) => entry.flag === assigned[1]);
    return flag?.takesValue ? forFlag(flag, `${flag.flag}=`) : { values: [], files: false };
  }
  const remaining = flags
    .filter((flag) => !used.has(flag.flag))
    .map(({ flag, description }) => ({ value: flag, hint: description }));
  if (current.startsWith('-')) return { values: matching(remaining), files: false };

  const children = positionals.length === 0 ? matching(childrenOf(path)) : [];
  const parameters = (command ? parametersOf(command) : []).filter((parameter) => parameter.positional);
  for (const [index, parameter] of parameters.entries()) input[parameter.name] = positionals[index];
  const last = parameters.at(-1);
  const next = parameters[positionals.length] ?? (last?.kind === 'list' ? last : undefined);
  if (next) {
    const { values, files } = await valuesOf(undefined, next);
    return { values: [...children, ...values], files };
  }
  // With nothing else left to say, show the options.
  if (children.length === 0 && current === '' && command) return { values: remaining, files: false };
  return { values: children, files: false };
}

/** Splits a command line the way a shell does, as far as completing its last word needs. */
export function splitLine(line: string): { words: string[]; quoted: boolean } {
  const words: string[] = [];
  let word: string | undefined;
  let quote: string | undefined;
  for (let at = 0; at < line.length; at++) {
    const character = line[at] ?? '';
    if (quote) {
      if (character === quote) quote = undefined;
      else word += character;
    } else if (character === '"' || character === "'") {
      quote = character;
      word ??= '';
    } else if (character === '\\') word = (word ?? '') + (line[++at] ?? '');
    else if (/\s/.test(character)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else word = (word ?? '') + character;
  }
  return { words: [...words, word ?? ''], quoted: quote !== undefined };
}

/** What the completion scripts read: a line for each value with its description, and an empty value for files. */
function format({ values, files }: Completion, write: (value: string) => string): string {
  const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
  const lines = values.map(({ value, hint = '' }) => `${write(value)}\t${oneLine(hint)}`);
  return [...lines, ...(files ? ['\tfiles'] : [])].map((line) => `${line}\n`).join('');
}

/** Answers a completion script. Says nothing if something goes wrong, as there is no good place to say it. */
export async function answer(
  args: readonly string[],
  environment: { env: NodeJS.ProcessEnv; streams: Streams },
): Promise<string> {
  const [shell, ...words] = args;
  try {
    if (shell === 'bash') {
      const line = splitLine(words[0] ?? '');
      const current = line.words.at(-1) ?? '';
      // Bash starts a new word at these, and replaces only what comes after.
      const skip = line.quoted
        ? 0
        : Math.max(...[':', '=', '@'].map((mark) => current.lastIndexOf(mark))) + 1;
      const quote = (value: string) => (line.quoted ? value : value.replace(/[^\w./:=@%+,-]/g, '\\$&'));
      return format(await complete(line.words.slice(1), environment), (value) => quote(value.slice(skip)));
    }
    if (shell === 'powershell') {
      const line = splitLine((environment.env.MACARON_COMPLETE_LINE ?? '').replaceAll('\\', '\\\\'));
      const quote = (value: string) =>
        /^[\w./:=\\-]+$/.test(value) ? value : `'${value.replaceAll("'", "''")}'`;
      return format(await complete(line.words.slice(1), environment), quote);
    }
    return format(await complete(words, environment), (value) => value);
  } catch (error) {
    if (environment.env.MACARON_COMPLETE_DEBUG) throw error;
    return '';
  }
}
