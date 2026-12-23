import { MacaronError, type PortRule, portRuleSchema } from '@sugarcoat.sh/macaron-core';
import { z } from 'zod';
import { defineCommand } from '../define.ts';
import type { Terminal } from '../terminal.ts';
import { DEVICE_ERRORS } from './shared.ts';

const endpoint = (description: string) =>
  z.string().min(1).describe(description).meta({ placeholder: 'port' });

function ruleText(terminal: Terminal, rule: PortRule): string {
  const computer = `this computer ${terminal.style('cyan', rule.computer)}`;
  const device = `device ${terminal.style('cyan', rule.device)}`;
  return rule.direction === 'forward' ? `${computer} → ${device}` : `${device} → ${computer}`;
}

const ruleOutput = z.object({ rule: portRuleSchema });

export const networkReverse = defineCommand({
  path: ['network', 'reverse'],
  summary: 'Let the device reach a port on this computer.',
  description:
    'An app that connects to localhost on the device then reaches this computer, for example a development server. ' +
    'The rule lasts until the device disconnects or restarts.',
  input: z.object({
    devicePort: endpoint('Port on the device.'),
    computerPort: endpoint('Port on this computer. Default: the same.').optional(),
  }),
  positionals: ['devicePort', 'computerPort'],
  output: ruleOutput,
  usesDevice: true,
  errors: [...DEVICE_ERRORS, 'INVALID_ARGUMENT', 'PORT_UNAVAILABLE'],
  examples: [
    { command: 'macaron network reverse 8081', description: 'Reach a React Native or Vite server' },
    { command: 'macaron network reverse 8000 3000', description: 'Use different ports' },
  ],
  prompt: { devicePort: async ({ prompts }) => prompts?.text('Port', { placeholder: '3000' }) },
  plan: async (context, { devicePort, computerPort = devicePort }) => ({
    summary: `Send port ${devicePort} of ${(await context.device()).name} to port ${computerPort} of this computer.`,
    effects: [],
  }),
  run: async (context, { devicePort, computerPort }) => ({
    rule: await (await context.device()).network.reverse(devicePort, computerPort, {
      signal: context.signal,
    }),
  }),
  render: ({ terminal }, { rule }) => terminal.success(ruleText(terminal, rule)),
});

export const networkForward = defineCommand({
  path: ['network', 'forward'],
  summary: 'Let this computer reach a port on the device.',
  description:
    'Port 0 picks a free port and prints it. Besides ports, takes addresses such as localabstract:chrome_devtools_remote.',
  input: z.object({
    computerPort: endpoint('Port on this computer, or 0 for any free one.'),
    devicePort: endpoint('Port on the device. Default: the same.').optional(),
  }),
  positionals: ['computerPort', 'devicePort'],
  output: ruleOutput,
  usesDevice: true,
  errors: [...DEVICE_ERRORS, 'INVALID_ARGUMENT', 'PORT_UNAVAILABLE'],
  examples: [
    { command: 'macaron network forward 8080', description: 'Reach a server running on the device' },
    {
      command: 'macaron network forward 9222 localabstract:chrome_devtools_remote',
      description: 'Debug Chrome on the device',
    },
  ],
  prompt: { computerPort: async ({ prompts }) => prompts?.text('Port', { placeholder: '8080' }) },
  plan: async (context, { computerPort, devicePort = computerPort }) => ({
    summary: `Send port ${computerPort} of this computer to ${devicePort} of ${(await context.device()).name}.`,
    effects: [],
  }),
  run: async (context, { computerPort, devicePort }) => ({
    rule: await (await context.device()).network.forward(computerPort, devicePort, {
      signal: context.signal,
    }),
  }),
  render: ({ terminal }, { rule }) => terminal.success(ruleText(terminal, rule)),
});

export const networkList = defineCommand({
  path: ['network', 'list'],
  summary: 'List port forwarding rules.',
  input: z.object({}),
  output: z.object({ rules: z.array(portRuleSchema) }),
  usesDevice: true,
  errors: DEVICE_ERRORS,
  examples: [{ command: 'macaron network list', description: 'Show what is forwarded' }],
  run: async (context) => ({
    rules: await (await context.device()).network.list({ signal: context.signal }),
  }),
  render: ({ terminal }, { rules }) => {
    if (rules.length === 0) terminal.line('No ports are forwarded.');
    for (const rule of rules) terminal.line(ruleText(terminal, rule));
  },
});

export const networkRemove = defineCommand({
  path: ['network', 'remove'],
  summary: 'Remove port forwarding rules.',
  description: 'Names the port that is listened on: on this computer for forward, on the device for reverse.',
  input: z.object({
    port: endpoint('Port of the rule to remove.').optional(),
    direction: z
      .enum(['forward', 'reverse'])
      .optional()
      .describe('Needed only when both kinds listen on the port.'),
    all: z.boolean().default(false).describe('Remove every rule of this device.'),
  }),
  positionals: ['port'],
  output: z.object({ removed: z.array(portRuleSchema) }),
  usesDevice: true,
  errors: [...DEVICE_ERRORS, 'MISSING_ARGUMENT', 'PORT_RULE_NOT_FOUND'],
  examples: [
    { command: 'macaron network remove 3000', description: 'Remove one rule' },
    { command: 'macaron network remove --all', description: 'Remove all rules of the device' },
  ],
  plan: async (_, { port, all }) => ({
    summary: all ? 'Remove every rule of the device.' : `Remove the rule for port ${port}.`,
    effects: [],
  }),
  run: async (context, { port, direction, all }) => {
    const { network } = await context.device();
    const { signal } = context;
    if (all) return { removed: await network.removeAll({ signal }) };
    if (port === undefined) {
      throw new MacaronError('MISSING_ARGUMENT', 'Missing <port>.', {
        suggestion: 'Name the port, or pass --all.',
      });
    }
    if (direction) return { removed: [await network.remove(direction, port, { signal })] };
    const endpoint = /^\d+$/.test(port) ? `tcp:${port}` : port;
    const matches = (await network.list({ signal })).filter(
      (rule) => (rule.direction === 'forward' ? rule.computer : rule.device) === endpoint,
    );
    if (matches.length > 1) {
      throw new MacaronError('INVALID_ARGUMENT', `Both directions listen on ${endpoint}.`, {
        suggestion: 'Pass --direction forward or --direction reverse.',
      });
    }
    return { removed: [await network.remove(matches[0]?.direction ?? 'reverse', port, { signal })] };
  },
  render: ({ terminal }, { removed }) => {
    if (removed.length === 0) terminal.line('There was nothing to remove.');
    for (const rule of removed) terminal.success(`Removed ${ruleText(terminal, rule)}`);
  },
});
