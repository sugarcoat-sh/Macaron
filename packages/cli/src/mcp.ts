import { realpath } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { type CallToolResult, McpServer, type ServerContext } from '@modelcontextprotocol/server';
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
import { Macaron, MacaronError, type ProgressEvent, parseDuration } from '@sugarcoat.sh/macaron-core';
import { z } from 'zod';
import * as app from './commands/app.ts';
import * as debug from './commands/debug.ts';
import * as device from './commands/device.ts';
import * as emulator from './commands/emulator.ts';
import * as environment from './commands/environment.ts';
import * as file from './commands/files.ts';
import { PERMISSIONS, type Permission } from './commands/mcp.ts';
import * as network from './commands/network.ts';
import * as project from './commands/project.ts';
import * as publishing from './commands/publish.ts';
import * as signing from './commands/signing.ts';
import * as ui from './commands/ui.ts';
import { createContext } from './context.ts';
import type { AnyCommand, CommandContext, GlobalOptions } from './define.ts';
import { DEVICE_OPTION } from './options.ts';
import { Terminal } from './terminal.ts';
import { VERSION } from './version.ts';

/** Progress of a download can change a hundred times a second. */
const PROGRESS_INTERVAL_MS = 500;

export interface Tool {
  command: AnyCommand;
  /** Destructive commands need the permission of that name without saying so here. */
  needs?: Permission;
  /** Fields of the command that make no sense for an agent. */
  without?: readonly string[];
  /** Replaces the description of the command, where that is about using a terminal. */
  description?: string;
  /** Checks and completes the input, where the schema of the command cannot. */
  prepare?(input: Input, context: CommandContext, allowed: ReadonlySet<Permission>): Promise<Input>;
  /** Answers in place of the command. */
  respond?(context: CommandContext): Promise<CallToolResult>;
}

type Input = Record<string, unknown>;

/** The real path of a file that may not exist yet. */
async function realTarget(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : resolve(await realTarget(parent), relative(parent, path));
  }
}

/**
 * Agents often run in a sandbox that keeps them from changing files outside of the project. This server does not, so
 * it must not become the way around it.
 */
async function assertWritable(path: string): Promise<void> {
  const root = await realpath(process.cwd());
  const target = await realTarget(resolve(path));
  if (target === root || target.startsWith(root.endsWith(sep) ? root : root + sep)) return;
  throw new MacaronError('NOT_ALLOWED', `${target} is outside of ${root}, where this server runs.`, {
    suggestion: 'Write to a path inside that directory.',
  });
}

async function prepareSigning(
  input: Input,
  { macaron }: CommandContext,
  allowed: ReadonlySet<Permission>,
): Promise<Input> {
  const { key, keystore, file: source, output } = input;
  await assertWritable(macaron.signing.outputFor(String(source), output as string | undefined));
  const name = keystore ?? key ?? (await macaron.keys.defaultName());
  if (allowed.has('signing') || name === undefined || (keystore === undefined && name === 'debug'))
    return input;
  throw new MacaronError('NOT_ALLOWED', `Signing with ${name} is not allowed here. Only the debug key is.`, {
    suggestion: 'The user can allow it by starting this server with: macaron mcp --allow signing',
  });
}

/**
 * The commands that agents get, in the order they are listed. Those left out are of no use to them, change how the
 * computer of the user is set up, or handle private keys. Every tool costs an agent some of its attention.
 */
export const TOOLS: readonly Tool[] = [
  { command: project.projectInfo },
  { command: project.build },
  {
    command: project.run,
    // The last build lacks what the agent has just changed.
    without: ['logs', 'last'],
    description:
      'Uses the connected device, or starts an emulator if there is none. The emulator boots while the app is built.',
  },
  {
    command: project.test,
    description:
      'Runs unit tests on this computer, or with connected set, instrumented tests on a device. Failed tests are listed in the error, with their stack traces in its details.',
  },
  { command: device.deviceList },
  { command: device.deviceInfo },
  { command: emulator.emulatorList },
  { command: emulator.emulatorCreate },
  {
    command: emulator.emulatorStart,
    description: 'Set wait to get a device that is ready for use. It keeps running until emulator_stop.',
  },
  { command: emulator.emulatorStop },
  { command: ui.uiInspect },
  {
    command: ui.uiTap,
    description: 'Waits until the element is there and enabled, for 10 seconds by default.',
  },
  { command: ui.uiWait, description: 'Gives up after 10 seconds by default. Fails if it did not happen.' },
  {
    command: debug.screenCapture,
    without: ['file'],
    description:
      'Returns the screen as an image. To read text or find out where to tap, ui_inspect is more exact. ' +
      'Apps can forbid screenshots of their windows, in which case those areas are black.',
    respond: async (context) => {
      const { id, screen } = await context.device();
      const { data, width, height } = await screen.screenshot({ signal: context.signal });
      const text = JSON.stringify({ device: id, width, height });
      return {
        content: [
          { type: 'image', data: data.toString('base64'), mimeType: 'image/png' },
          { type: 'text', text },
        ],
      };
    },
  },
  { command: debug.inputTap },
  { command: debug.inputSwipe },
  { command: debug.inputText, description: 'Types into the field that has the focus. Printable ASCII only.' },
  { command: debug.inputKey },
  {
    command: debug.logs,
    without: ['follow', 'output'],
    description:
      'Returns the newest 100 matching entries unless lines or since says otherwise. ' +
      'With app, entries are matched by the user id Android gave the app, so those from before a restart or crash are included.',
    prepare: async (input) =>
      input.lines === undefined && input.since === undefined ? { ...input, lines: 100 } : input,
  },
  { command: app.appList },
  { command: app.appInfo },
  { command: app.appInstall },
  { command: app.appLaunch },
  { command: app.appStop },
  { command: app.appGrant },
  { command: app.appRevoke },
  { command: app.appClear },
  { command: app.appUninstall },
  { command: file.fileList },
  { command: file.filePush },
  {
    command: file.filePull,
    prepare: async (input) => {
      await assertWritable(String(input.target));
      return input;
    },
  },
  { command: file.fileDelete },
  { command: network.networkReverse },
  {
    command: device.deviceShell,
    needs: 'shell',
    description: 'Takes one string with shell syntax, or one for each word. Returns what it prints.',
  },
  { command: environment.doctor },
  { command: environment.sdkInfo },
  { command: environment.sdkList },
  { command: environment.sdkSearch, description: 'Leaves out previews and betas unless all is set.' },
  {
    command: environment.sdkInstall,
    needs: 'licenses',
    without: ['acceptLicenses'],
    description: "Uses Google's own package manager. sdk_search finds the names of packages.",
  },
  { command: environment.sdkUninstall },
  { command: emulator.emulatorReset },
  { command: emulator.emulatorDelete },
  { command: signing.keyList },
  { command: signing.sign, prepare: prepareSigning },
  { command: signing.signInfo },
  ...[publishing.publish, publishing.publishStatus, publishing.publishPromote, publishing.publishRollout].map(
    (command): Tool => ({ command, needs: 'publishing' }),
  ),
];

export const toolName = (tool: Tool): string => tool.command.path.join('_');

export const permissionFor = (tool: Tool): Permission | undefined =>
  tool.needs ?? (tool.command.destructive ? 'destructive' : undefined);

/** What a tool takes: the fields of its command, and the global options that matter to an agent. */
function inputOf({ command, without = [] }: Tool): z.ZodObject {
  const fields = Object.entries(command.input.shape).filter(([name]) => !without.includes(name));
  return z.strictObject({
    ...Object.fromEntries(fields),
    ...(command.usesDevice ? { device: z.string().optional().describe(DEVICE_OPTION.description) } : {}),
    ...(command.handlesTimeout
      ? { timeout: z.string().optional().describe('Give up after this long, such as 30s or 5m.') }
      : {}),
  });
}

function instructions(allowed: ReadonlySet<Permission>): string {
  const forbidden = (Object.keys(PERMISSIONS) as Permission[]).filter((name) => !allowed.has(name));
  return [
    'Macaron builds, runs and inspects Android apps on devices and emulators.',
    'A typical loop: "run" builds the app in the working directory, installs and launches it. "ui_inspect" lists what is on the screen, "ui_tap" and "input_text" use it, "logs" with level error shows what went wrong. Then change the code and run again.',
    'If no device is connected, start an emulator, or let "run" do so. With several, pass device.',
    'Suggestions in errors may name commands and options of the command line. The tools and their fields are called the same, so "macaron app launch" is "app_launch".',
    ...(forbidden.length > 0
      ? [
          `The user has not allowed you to ${forbidden.map((name) => `${PERMISSIONS[name]} ("${name}")`).join(', ')}. If a task needs it, ask them to add --allow with that word to the command that starts this server. Do not look for a way around it.`,
        ]
      : []),
  ].join('\n');
}

/** Tells the client what is going on, if it asked to know. */
function progressReporter({ mcpReq }: ServerContext): (event: ProgressEvent) => void {
  const progressToken = mcpReq._meta?.progressToken;
  if (progressToken === undefined) return () => {};
  let progress = 0;
  let last = Number.NEGATIVE_INFINITY;
  return ({ message, percent }) => {
    const now = performance.now();
    if (now - last < PROGRESS_INTERVAL_MS) return;
    last = now;
    const params = {
      progressToken,
      progress: ++progress,
      message: percent === null ? message : `${message} (${percent}%)`,
    };
    // The client may be gone. The operation notices that by itself.
    mcpReq.notify({ method: 'notifications/progress', params }).catch(() => {});
  };
}

function readTimeout(text: unknown): number | undefined {
  if (text === undefined) return undefined;
  const timeout = parseDuration(String(text));
  if (timeout) return timeout;
  throw new MacaronError('INVALID_ARGUMENT', `"${text}" is not a valid duration, such as 30s or 5m.`);
}

/** Builds a server with the tools that are allowed. */
export function createServer(
  { terminal, options: defaults }: Pick<CommandContext, 'terminal' | 'options'>,
  allowed: ReadonlySet<Permission>,
): McpServer {
  const server = new McpServer(
    { name: 'macaron', version: VERSION },
    {
      instructions: instructions(allowed),
      logger: { warn: (...args) => terminal.streams.stderr.write(`${args.join(' ')}\n`) },
    },
  );
  // stdout belongs to the protocol.
  const silent = new Terminal(
    { ...terminal.streams, stdout: terminal.streams.stderr },
    { json: true, quiet: true, verbose: false },
  );

  const call = async (tool: Tool, input: Input, request: ServerContext): Promise<CallToolResult> => {
    const { command } = tool;
    const { device: named, timeout, ...fields } = input;
    const options: GlobalOptions = {
      ...{ json: true, nonInteractive: true, quiet: true, verbose: false, yes: true, dryRun: false },
      device: (named as string | undefined) ?? defaults.device,
      timeout: readTimeout(timeout) ?? defaults.timeout,
    };
    const context = createContext({
      macaron: new Macaron(),
      signal: request.mcpReq.signal,
      options,
      terminal: silent,
      prompts: undefined,
      onProgress: progressReporter(request),
    });
    if (tool.respond) return tool.respond(context);
    if (!command.run) throw new Error(`${toolName(tool)} has no result.`);
    // Whoever allowed installing packages has accepted the licence with it.
    const consent = tool.needs === 'licenses' ? { acceptLicenses: true } : {};
    const complete = { ...fields, ...consent };
    const prepared = tool.prepare ? await tool.prepare(complete, context, allowed) : complete;
    // Fields that were left out for agents get their defaults here.
    const result = (await command.run(context, command.input.parse(prepared))) as Record<string, unknown>;
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
  };

  for (const tool of TOOLS) {
    const permission = permissionFor(tool);
    if (permission && !allowed.has(permission)) continue;
    const { command } = tool;
    const about = tool.description ?? command.description;
    server.registerTool(
      toolName(tool),
      {
        description: about ? `${command.summary} ${about}` : command.summary,
        inputSchema: inputOf(tool),
        ...(tool.respond ? {} : { outputSchema: command.output }),
        annotations: {
          readOnlyHint: command.plan === undefined && !command.passThrough,
          destructiveHint: command.destructive ?? command.passThrough ?? false,
          openWorldHint: tool.needs === 'publishing',
        },
      },
      async (input: Input, request: ServerContext) => {
        try {
          return await call(tool, input, request);
        } catch (error) {
          return {
            content: [{ type: 'text', text: JSON.stringify(MacaronError.from(error)) }],
            isError: true,
          };
        }
      },
    );
  }
  return server;
}

/** Serves one client over stdin and stdout, until it closes them. */
export async function serve(context: CommandContext, allowed: ReadonlySet<Permission>): Promise<void> {
  const { signal, terminal } = context;
  const { stdin, stdout } = terminal.streams;
  if (stdin.isTTY) {
    terminal.note(
      'This is for coding agents, which start it themselves. Add this command to the configuration of yours:\n' +
        '  claude mcp add macaron -- macaron mcp\n' +
        'For others, see https://github.com/sugarcoat-sh/Macaron/blob/main/docs/agents.md\n' +
        'Waiting for one anyway. Press Ctrl-C to stop.',
    );
  }
  const handle = serveStdio(() => createServer(context, allowed), {
    transport: new StdioServerTransport(stdin, stdout),
  });
  await new Promise<void>((done) => {
    for (const event of ['end', 'close']) stdin.once(event, () => done());
    signal.addEventListener('abort', () => done(), { once: true });
  });
  await handle.close();
}
