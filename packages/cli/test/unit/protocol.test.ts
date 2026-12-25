import { describe, expect, it } from 'vitest';
import { COMMANDS } from '../../src/commands/index.ts';
import { METHODS } from '../../src/methods.ts';
import { LineDecoder } from '../../src/protocol.ts';

describe('message framing', () => {
  it('puts lines together from any pieces', () => {
    const text = '{"a":1}\n\n{"b":"\u2028é"}\n{"c":3}\n';
    for (const size of [1, 3, 7, 100]) {
      const decoder = new LineDecoder();
      const lines: string[] = [];
      for (let at = 0; at < text.length; at += size) lines.push(...decoder.push(text.slice(at, at + size)));
      expect(lines, `pieces of ${size}`).toEqual(['{"a":1}', '{"b":"\u2028é"}', '{"c":3}']);
    }
  });

  it('gives up on a line that never ends', () => {
    const decoder = new LineDecoder(10);
    decoder.push('12345678');
    expect(() => decoder.push('9012')).toThrow(/longer than 10/);
  });
});

describe('methods', () => {
  it('are named after the commands they run', () => {
    for (const [name, command] of Object.entries(METHODS)) {
      expect(command.path.join('.')).toBe(name);
      const only = ['input.touch', 'input.touches', 'screen.image', 'screen.stream'];
      if (!only.includes(name)) expect(COMMANDS).toContain(command);
      expect(Boolean(command.run ?? command.stream), name).toBe(true);
      if (command.destructive) expect(command.plan, name).toBeDefined();
    }
  });

  it('do not include running arbitrary programs', () => {
    expect(Object.keys(METHODS)).not.toContain('device.shell');
    expect(Object.keys(METHODS)).not.toContain('raw');
  });
});
