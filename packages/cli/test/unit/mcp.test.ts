import { describe, expect, it } from 'vitest';
import { COMMANDS } from '../../src/commands/index.ts';
import { permissionFor, TOOLS, toolName } from '../../src/mcp.ts';

describe('MCP tools', () => {
  it.each(TOOLS.map((tool) => [toolName(tool), tool] as const))('%s is safe to offer', (_, tool) => {
    const { command } = tool;
    expect(COMMANDS).toContain(command);
    expect(Boolean(command.run ?? tool.respond)).toBe(true);
    if (command.destructive) expect(permissionFor(tool)).toMatch(/^(destructive|publishing)$/);
    for (const name of tool.without ?? []) expect(command.input.shape).toHaveProperty(name);
    // Descriptions of commands are for people at a terminal, and options such as --json mean nothing to an agent.
    expect(tool.description ?? command.description ?? '').not.toMatch(/--\w|Ctrl-C/);
  });

  it('leaves out what an agent has no business doing', () => {
    const names = TOOLS.map(toolName);
    for (const name of ['key_create', 'key_import', 'key_backup', 'key_delete', 'config_set', 'setup', 'raw'])
      expect(names).not.toContain(name);
  });
});
