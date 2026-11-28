// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { normalizeToolCall, OPENCODE_TOOL_TABLE } from '../normalizeToolCall';

// The 17 tool ids that OpenCode v1.19.5 registers, each with the file and line that names it.
const FIXTURE: Array<{ id: string; file: string; line: number }> = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/opencode-1.19.5-tool-ids.json', import.meta.url)), 'utf8'),
);

const EXT_DEV = 'mcp__nimbalyst-extension-dev__renderer_eval';

describe('normalizeToolCall', () => {
  it('1 pin test: every OpenCode v1.19.5 id in the fixture has a row in the table', () => {
    expect(FIXTURE).toHaveLength(17);
    for (const { id } of FIXTURE) expect(Object.prototype.hasOwnProperty.call(OPENCODE_TOOL_TABLE, id)).toBe(true);
    // The table also holds `batch`, which the spec keeps as a deny row: 18 rows in all.
    expect(Object.keys(OPENCODE_TOOL_TABLE).sort()).toEqual([...FIXTURE.map((f) => f.id), 'batch'].sort());
  });

  it('2 the 15 mapped ids give their rule names', () => {
    const expected: Record<string, string> = {
      bash: 'Bash', read: 'Read', glob: 'Glob', grep: 'Grep', edit: 'Edit', write: 'Write', task: 'Task',
      webfetch: 'WebFetch', todowrite: 'TodoWrite', websearch: 'WebSearch', skill: 'Skill',
      question: 'AskUserQuestion', apply_patch: 'apply_patch', lsp: 'lsp', plan_exit: 'plan_exit',
    };
    expect(Object.keys(expected)).toHaveLength(15);
    for (const [id, name] of Object.entries(expected)) {
      expect(normalizeToolCall('opencode', id, {}, '/w')?.tool).toBe(name);
    }
  });

  it('3 execute, batch and invalid give null', () => {
    for (const id of ['execute', 'batch', 'invalid']) expect(normalizeToolCall('opencode', id, {}, '/w')).toBeNull();
  });

  it('4 an id outside the table with no underscore gives null', () =>
    expect(normalizeToolCall('opencode', 'weird', {}, '/w')).toBeNull());

  it('5 an id outside the table with an underscore keeps its key as the tool name', () =>
    expect(normalizeToolCall('opencode', 'github_create_issue', { a: 1 }, '/w')).toEqual({
      tool: 'github_create_issue', input: { a: 1 }, cwd: '/w',
    }));

  it('6 the extension-dev server gets one tool name on all three providers', () => {
    expect(normalizeToolCall('opencode', 'nimbalyst-extension-dev_renderer_eval', {}, '/w')?.tool).toBe(EXT_DEV);
    expect(normalizeToolCall('claude-code', EXT_DEV, {}, '/w')?.tool).toBe(EXT_DEV);
    expect(normalizeToolCall('codex', EXT_DEV, {}, '/w')?.tool).toBe(EXT_DEV);
  });

  it('7 a server whose name only starts like extension-dev is not mapped to it', () => {
    const call = normalizeToolCall('opencode', 'nimbalyst-extension-dev-kit_x', {}, '/w');
    expect(call?.tool).toBe('nimbalyst-extension-dev-kit_x');
    expect(call?.tool.startsWith('mcp__nimbalyst-extension-dev__')).toBe(false);
  });

  it('8 the returned call carries the cwd it got', () => {
    expect(normalizeToolCall('opencode', 'bash', { command: 'ls' }, '/some/dir')?.cwd).toBe('/some/dir');
    expect(normalizeToolCall('codex', 'Bash', { command: 'ls' }, '/other')?.cwd).toBe('/other');
  });

  it('9 Codex Bash and mcp tools keep their names and inputs', () => {
    expect(normalizeToolCall('codex', 'Bash', { command: 'ls' }, '/w')).toEqual({
      tool: 'Bash', input: { command: 'ls' }, cwd: '/w',
    });
    expect(normalizeToolCall('codex', 'mcp__srv__tool', { x: 1 }, '/w')).toEqual({
      tool: 'mcp__srv__tool', input: { x: 1 }, cwd: '/w',
    });
  });

  it('10 Codex apply_patch keeps its name and moves tool_input.command to input.patchText', () => {
    const call = normalizeToolCall('codex', 'apply_patch', { command: '*** Begin Patch\n*** End Patch' }, '/w');
    expect(call?.tool).toBe('apply_patch');
    expect(call?.input).toEqual({ patchText: '*** Begin Patch\n*** End Patch' });
  });

  it('11 Claude Code Bash, Write and mcp tools pass through', () => {
    for (const [tool, input] of [
      ['Bash', { command: 'ls' }],
      ['Write', { file_path: '/a', content: 'x' }],
      ['mcp__srv__tool', { y: 2 }],
    ] as const) {
      expect(normalizeToolCall('claude-code', tool, input, '/w')).toEqual({ tool, input, cwd: '/w' });
    }
  });

  it('12 OpenCode edit with filePath gives input.file_path', () => {
    const call = normalizeToolCall('opencode', 'edit', { filePath: '/a' }, '/w');
    expect((call?.input as { file_path?: string }).file_path).toBe('/a');
  });
});
