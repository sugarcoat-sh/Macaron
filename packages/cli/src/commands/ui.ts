import {
  MacaronError,
  type UiElement,
  type UiTarget,
  uiElementSchema,
  uiSnapshotSchema,
} from '@sugarcoat.sh/macaron-core';
import { z } from 'zod';
import { type CommandContext, defineCommand } from '../define.ts';
import type { Terminal } from '../terminal.ts';
import { DEVICE_ERRORS } from './shared.ts';

const UI_ERRORS = [...DEVICE_ERRORS, 'UI_UNAVAILABLE'] as const;

const targetFields = {
  text: z
    .string()
    .min(1)
    .optional()
    .describe('Text or description of the element, or part of it. Case does not matter.'),
  id: z
    .string()
    .min(1)
    .optional()
    .describe('Resource id such as login, or test tag. With a text, both have to match.'),
};

function targetOf({ text, id }: { text?: string; id?: string }): UiTarget {
  if (text !== undefined || id !== undefined) return { text, id };
  throw new MacaronError('MISSING_ARGUMENT', 'Missing what to look for.', {
    suggestion: 'Pass a text, such as "Sign in", or --id.',
  });
}

const askText = ({ prompts }: CommandContext) =>
  prompts?.text('Text of the element') ?? Promise.resolve(undefined);

function elementText(terminal: Terminal, element: UiElement): string {
  const { type, text, description, id, states, center } = element;
  const says = [text, description].filter((value) => value !== null).map((value) => JSON.stringify(value));
  return [
    `${'  '.repeat(element.depth)}${type}`,
    ...new Set(says),
    ...(id ? [terminal.style('cyan', `#${id.replace(/^.*:id\//, '')}`)] : []),
    ...(states.length > 0 ? [states.join(', ')] : []),
    terminal.style('dim', `${center.x},${center.y}`),
  ].join('  ');
}

export const uiInspect = defineCommand({
  path: ['ui', 'inspect'],
  summary: 'List the elements on the screen.',
  description:
    'Shows the texts, buttons and fields of the window in front, as the app describes them to screen readers, and where to tap ' +
    'them. This includes web pages in apps. Games and other drawn content usually do not describe themselves.',
  input: z.object({
    all: z.boolean().default(false).describe('Include containers that have no text and do nothing.'),
  }),
  output: uiSnapshotSchema.extend({ device: z.string() }),
  usesDevice: true,
  errors: UI_ERRORS,
  examples: [
    { command: 'macaron ui inspect', description: 'See what is on the screen' },
    { command: 'macaron ui inspect --json', description: 'Positions and states for scripts' },
  ],
  run: async (context, { all }) => {
    const device = await context.device();
    return { ...(await device.ui.inspect({ all, signal: context.signal })), device: device.id };
  },
  render: ({ terminal }, { app, elements }) => {
    if (app) terminal.note(app);
    for (const element of elements) terminal.line(elementText(terminal, element));
    if (elements.length === 0) terminal.note('Nothing on the screen describes itself. Try a screenshot.');
  },
});

export const uiTap = defineCommand({
  path: ['ui', 'tap'],
  summary: 'Tap an element by its text or id.',
  description:
    'Waits until the element is there and enabled, for 10 seconds unless --timeout says otherwise.',
  input: z.object({
    ...targetFields,
    index: z.number().int().nonnegative().optional().describe('Which one, from 0, when several match.'),
  }),
  positionals: ['text'],
  output: z.object({ element: uiElementSchema, device: z.string() }),
  usesDevice: true,
  handlesTimeout: true,
  errors: [...UI_ERRORS, 'ELEMENT_NOT_FOUND', 'ELEMENT_AMBIGUOUS'],
  examples: [
    { command: 'macaron ui tap "Sign in"', description: 'Tap a button' },
    { command: 'macaron ui tap --id email', description: 'Focus a field, to type into it' },
  ],
  prompt: { text: async (context, { id }) => (id === undefined ? askText(context) : undefined) },
  plan: async (context, input) => ({
    summary: `Tap ${input.text ?? input.id} on ${(await context.device()).name}.`,
    effects: [],
  }),
  run: async (context, { index, ...input }) => {
    const target = targetOf(input);
    const device = await context.device();
    const { signal, options } = context;
    return {
      element: await device.ui.tap(target, { index, timeout: options.timeout, signal }),
      device: device.id,
    };
  },
  render: ({ terminal }, { element }) =>
    terminal.success(`Tapped ${elementText(terminal, { ...element, depth: 0 })}`),
});

export const uiWait = defineCommand({
  path: ['ui', 'wait'],
  summary: 'Wait until an element appears or disappears.',
  description: 'Gives up after 10 seconds unless --timeout says otherwise. Fails if it did not happen.',
  input: z.object({
    ...targetFields,
    gone: z.boolean().default(false).describe('Wait until it is no longer there.'),
  }),
  positionals: ['text'],
  output: z.object({ element: uiElementSchema.nullable(), device: z.string() }),
  usesDevice: true,
  handlesTimeout: true,
  errors: [...UI_ERRORS, 'ELEMENT_NOT_FOUND', 'OPERATION_TIMEOUT'],
  examples: [
    { command: 'macaron ui wait Welcome', description: 'Wait for the next screen' },
    { command: 'macaron ui wait Loading --gone --timeout 1m', description: 'Wait until loading is done' },
  ],
  prompt: { text: async (context, { id }) => (id === undefined ? askText(context) : undefined) },
  run: async (context, { gone, ...input }) => {
    const target = targetOf(input);
    const device = await context.device();
    const options = { timeout: context.options.timeout, signal: context.signal };
    if (!gone) return { element: await device.ui.waitFor(target, options), device: device.id };
    await device.ui.waitUntilGone(target, options);
    return { element: null, device: device.id };
  },
  render: ({ terminal }, { element }) =>
    terminal.success(element ? elementText(terminal, { ...element, depth: 0 }) : 'Gone'),
});
