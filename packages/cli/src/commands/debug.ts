import { createWriteStream } from 'node:fs';
import { finished } from 'node:stream/promises';
import { stripVTControlCharacters } from 'node:util';
import {
  LOG_LEVELS,
  type LogEntry,
  logEntrySchema,
  MacaronError,
  parseDuration,
  screenshotSchema,
} from '@sugarcoat.sh/macaron-core';
import { z } from 'zod';
import { defineCommand } from '../define.ts';
import type { Terminal } from '../terminal.ts';
import { DEVICE_ERRORS, suggestApps } from './shared.ts';

const DEFAULT_LINES = 500;

const LEVEL_STYLE = {
  verbose: 'dim',
  debug: 'blue',
  info: 'green',
  warning: 'yellow',
  error: 'red',
  fatal: 'magenta',
} as const;

export function formatEntry(terminal: Terminal, entry: LogEntry): string {
  const time = new Date(entry.timestamp);
  const pad = (value: number, length = 2) => String(value).padStart(length, '0');
  const clock = `${pad(time.getHours())}:${pad(time.getMinutes())}:${pad(time.getSeconds())}.${pad(time.getMilliseconds(), 3)}`;
  const level = terminal.style(LEVEL_STYLE[entry.level], (entry.level[0] ?? '').toUpperCase());
  // Apps control what they log. Without their escape codes they cannot also control the terminal.
  const message = stripVTControlCharacters(entry.message);
  return `${terminal.style('dim', clock)} ${level} ${terminal.style('cyan', stripVTControlCharacters(entry.tag))}: ${message}`;
}

const logEventSchema = z.object({
  type: z.literal('log'),
  entry: logEntrySchema,
});

export const logs = defineCommand({
  path: ['logs'],
  summary: 'Read, follow and filter device logs.',
  description:
    `Prints the newest ${DEFAULT_LINES} matching entries unless --lines or --since says otherwise. ` +
    'With --app, entries are matched by the user id Android gave the app, so they keep coming when it restarts. ' +
    'With --follow, --timeout sets how long to listen, and --json prints one JSON object per line.',
  input: z.object({
    app: z.string().optional().describe('Only entries written by this app.').meta({ placeholder: 'package' }),
    level: z.enum(LOG_LEVELS).optional().describe('Lowest severity to include.'),
    tag: z.string().optional().describe('Only entries with exactly this tag.'),
    pid: z.number().int().positive().optional().describe('Only entries from this process.'),
    search: z
      .string()
      .optional()
      .describe('Only entries whose message contains this text.')
      .meta({ placeholder: 'text' }),
    since: z
      .string()
      .optional()
      .describe('Only entries from the last while, such as 10m.')
      .meta({ placeholder: 'duration' }),
    lines: z.number().int().positive().optional().describe('Newest entries to print.'),
    follow: z.boolean().default(false).describe('Keep printing new entries until cancelled.'),
    output: z
      .string()
      .optional()
      .describe('Write to this file instead, replacing it.')
      .meta({ placeholder: 'file' }),
  }),
  output: z.object({
    entries: z.array(logEntrySchema),
    truncated: z.boolean().describe('Whether older matching entries were left out.'),
    file: z.string().nullable().describe('Set with --output, in which case entries is empty.'),
    count: z.number(),
  }),
  usesDevice: true,
  errors: [...DEVICE_ERRORS, 'APP_NOT_FOUND', 'FILE_WRITE_FAILED'],
  examples: [
    { command: 'macaron logs --app com.example.app --follow', description: 'Follow one app' },
    { command: 'macaron logs --level error --since 10m', description: 'Look for recent errors' },
    { command: 'macaron logs --app com.example.app --json', description: 'Structured entries for scripts' },
    { command: 'macaron logs --since 1h --output app.log', description: 'Save logs to a file' },
  ],
  suggest: { app: suggestApps },
  event: logEventSchema,
  streams: (input) => input.follow && input.output === undefined,
  stream: async function* (context, input) {
    const device = await context.device();
    const limit = input.lines ?? (input.since === undefined ? DEFAULT_LINES : undefined);
    const options = { ...filters(input), limit, signal: context.signal };
    for await (const entry of device.logs.stream(options)) yield { type: 'log' as const, entry };
  },
  renderEvent: ({ terminal }, { entry }) => terminal.line(formatEntry(terminal, entry)),
  run: async (context, input) => {
    const device = await context.device();
    const { terminal, signal } = context;
    if (input.output === undefined) {
      const limit = input.lines ?? (input.since === undefined ? DEFAULT_LINES : undefined);
      const result = await device.logs.list({ ...filters(input), limit, signal });
      return { ...result, file: null, count: result.entries.length };
    }
    const file = createWriteStream(input.output, { mode: 0o600 });
    const failed = new Promise<never>((_, reject) => {
      file.once('error', (error) =>
        reject(new MacaronError('FILE_WRITE_FAILED', `Could not write ${input.output}: ${error.message}`)),
      );
    });
    failed.catch(() => {});
    let count = 0;
    const write = async () => {
      try {
        for await (const entry of device.logs.stream({ ...filters(input), follow: input.follow, signal })) {
          count++;
          const line = `${entry.timestamp} ${entry.pid} ${entry.tid} ${entry.level} ${entry.tag}: ${entry.message}\n`;
          if (!file.write(line)) await new Promise<void>((resolve) => file.once('drain', resolve));
        }
      } catch (error) {
        // Following only ever ends by being stopped. What was written until then is the result.
        if (!input.follow || !signal.aborted) throw error;
      } finally {
        file.end();
      }
      await finished(file);
    };
    await Promise.race([write(), failed]);
    terminal.endProgress();
    return { entries: [], truncated: false, file: input.output, count };
  },
  render: ({ terminal }, { entries, truncated, file, count }) => {
    if (file !== null) return terminal.success(`Wrote ${count} entries to ${file}`);
    for (const entry of entries) terminal.line(formatEntry(terminal, entry));
    if (entries.length === 0) terminal.note('No matching log entries.');
    if (truncated) terminal.note(`Older entries were left out. Show more with --lines or --since.`);
  },
});

function filters(input: {
  app?: string;
  level?: LogEntry['level'];
  tag?: string;
  pid?: number;
  search?: string;
  since?: string;
}) {
  const since = input.since === undefined ? undefined : parseDuration(input.since);
  if (input.since !== undefined && since === undefined) {
    throw new MacaronError('INVALID_ARGUMENT', `"${input.since}" is not a valid duration.`, {
      suggestion: 'Use a number with a unit, such as 30s, 10m or 2h.',
    });
  }
  return { app: input.app, level: input.level, tag: input.tag, pid: input.pid, search: input.search, since };
}

function defaultScreenshotName(): string {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString();
  return `screenshot-${local.slice(0, 19).replace('T', '-').replaceAll(':', '')}.png`;
}

export const screenCapture = defineCommand({
  path: ['screen', 'capture'],
  aliases: ['screenshot'],
  summary: 'Save a screenshot as a PNG file.',
  description: 'Apps can forbid screenshots of their windows, in which case those areas are black.',
  input: z.object({
    file: z
      .string()
      .optional()
      .describe('File to write, replacing it. Defaults to a name with the current time.'),
  }),
  positionals: ['file'],
  output: z.object({ screenshot: screenshotSchema, device: z.string() }),
  usesDevice: true,
  errors: [...DEVICE_ERRORS, 'SCREEN_CAPTURE_FAILED', 'FILE_WRITE_FAILED'],
  examples: [
    { command: 'macaron screen capture', description: 'Save to the current directory' },
    {
      command: 'macaron screen capture home.png --json',
      description: 'Choose the name and get the size back',
    },
  ],
  run: async (context, { file }) => {
    const device = await context.device();
    return {
      screenshot: await device.screen.capture(file ?? defaultScreenshotName(), { signal: context.signal }),
      device: device.id,
    };
  },
  render: ({ terminal }, { screenshot }) =>
    terminal.success(`Saved ${screenshot.path} (${screenshot.width}x${screenshot.height})`),
});

const coordinate = (description: string) => z.number().int().nonnegative().describe(description);
const inputOutput = z.object({ device: z.string() });

export const inputTap = defineCommand({
  path: ['input', 'tap'],
  summary: 'Tap the screen.',
  description: 'Coordinates are in pixels from the top left corner, as in a screenshot.',
  input: z.object({ x: coordinate('Horizontal position.'), y: coordinate('Vertical position.') }),
  positionals: ['x', 'y'],
  output: inputOutput,
  usesDevice: true,
  errors: DEVICE_ERRORS,
  examples: [
    { command: 'macaron input tap 540 1200', description: 'Tap the middle of a 1080 pixel wide screen' },
  ],
  plan: async (context, { x, y }) => ({
    summary: `Tap ${x},${y} on ${(await context.device()).name}.`,
    effects: [],
  }),
  run: async (context, { x, y }) => {
    const device = await context.device();
    await device.input.tap(x, y, { signal: context.signal });
    return { device: device.id };
  },
});

export const inputSwipe = defineCommand({
  path: ['input', 'swipe'],
  summary: 'Swipe across the screen.',
  description: 'Use the same start and end with a duration of 1000 for a long press.',
  input: z.object({
    fromX: coordinate('Start, horizontal.'),
    fromY: coordinate('Start, vertical.'),
    toX: coordinate('End, horizontal.'),
    toY: coordinate('End, vertical.'),
    duration: z
      .number()
      .int()
      .positive()
      .default(300)
      .describe('Milliseconds the swipe takes.')
      .meta({ placeholder: 'ms' }),
  }),
  positionals: ['fromX', 'fromY', 'toX', 'toY'],
  output: inputOutput,
  usesDevice: true,
  errors: DEVICE_ERRORS,
  examples: [{ command: 'macaron input swipe 540 1800 540 600', description: 'Scroll down' }],
  plan: async (context, input) => ({
    summary: `Swipe from ${input.fromX},${input.fromY} to ${input.toX},${input.toY} on ${(await context.device()).name}.`,
    effects: [],
  }),
  run: async (context, { fromX, fromY, toX, toY, duration }) => {
    const device = await context.device();
    await device.input.swipe(
      { x: fromX, y: fromY },
      { x: toX, y: toY },
      { duration, signal: context.signal },
    );
    return { device: device.id };
  },
});

export const inputText = defineCommand({
  path: ['input', 'text'],
  summary: 'Type text into the focused field.',
  description: 'Limited to printable ASCII, which is all that Android accepts this way.',
  input: z.object({ text: z.string().min(1).describe('Text to type.') }),
  positionals: ['text'],
  output: inputOutput,
  usesDevice: true,
  errors: DEVICE_ERRORS,
  examples: [{ command: 'macaron input text "hello world"', description: 'Type two words' }],
  plan: async (context) => ({ summary: `Type text on ${(await context.device()).name}.`, effects: [] }),
  run: async (context, { text }) => {
    const device = await context.device();
    await device.input.text(text, { signal: context.signal });
    return { device: device.id };
  },
});

export const inputKey = defineCommand({
  path: ['input', 'key'],
  summary: 'Press a key.',
  description:
    'Common keys: back, home, recents, enter, tab, backspace, escape, up, down, left, right, power, volume-up, volume-down. Any Android KEYCODE_ name works too.',
  input: z.object({ key: z.string().min(1).describe('Key name.') }),
  positionals: ['key'],
  output: inputOutput,
  usesDevice: true,
  errors: DEVICE_ERRORS,
  examples: [{ command: 'macaron input key back', description: 'Go back' }],
  plan: async (context, { key }) => ({
    summary: `Press ${key} on ${(await context.device()).name}.`,
    effects: [],
  }),
  run: async (context, { key }) => {
    const device = await context.device();
    await device.input.key(key, { signal: context.signal });
    return { device: device.id };
  },
});
