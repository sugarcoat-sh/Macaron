import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COMMANDS } from '../../src/commands/index.ts';
import { DEVICE_OPTION, GLOBAL_OPTIONS, parametersOf } from '../../src/options.ts';
import { createProgram } from '../../src/program.ts';
import { describeCommand } from '../../src/schema.ts';
import { VERSION } from '../../src/version.ts';

describe.each(COMMANDS.map((command) => [command.path.join(' '), command] as const))(
  '%s',
  (name, command) => {
    it('is documented', () => {
      expect(command.summary).toMatch(/^[A-Z].*\.$/);
      for (const example of command.examples)
        expect(example.command).toMatch(new RegExp(`^macaron ${name}\\b`));
      for (const parameter of parametersOf(command))
        expect(parameter.description, parameter.name).not.toBe('');
    });

    it('has examples that parse', async () => {
      for (const { command: line } of command.examples) {
        let reached: string | undefined;
        const program = createProgram(async (found) => {
          reached = found.path.join(' ');
        });
        program.exitOverride();
        const words = [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2] ?? '');
        await program.parseAsync(words.slice(1), { from: 'user' });
        expect(reached, line).toBe(name);
      }
    });

    it('is consistent', () => {
      const flags = parametersOf(command).flatMap((parameter) => parameter.flag ?? []);
      const reserved: string[] = [DEVICE_OPTION.flag, ...GLOBAL_OPTIONS.map((option) => option.flag)];
      expect(flags.filter((flag) => reserved.includes(flag))).toEqual([]);
      if (command.destructive) {
        expect(command.plan).toBeDefined();
        expect(command.errors).toContain('CONFIRMATION_REQUIRED');
      }
      expect(Boolean(command.run ?? command.stream ?? command.attach)).toBe(true);
      expect(() => JSON.stringify(describeCommand(command))).not.toThrow();
    });
  },
);

it('keeps the version in step with package.json', () => {
  const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8')) as {
    version: string;
  };
  expect(VERSION).toBe(manifest.version);
});
