/**
 * Maps the tool name that each AI provider uses to the tool name that the harness
 * rules use, so one rule works on every provider.
 *
 * Claude Code and Codex already use the rule names, so their calls pass through.
 * OpenCode uses its own lower-case ids, so those go through a table that was
 * checked against OpenCode v1.19.5 (see the fixture file in `__tests__/fixtures`).
 */
import type { ToolCall } from '@nimbalyst/extension-sdk/harness';

/** The prefix that the tools of the Nimbalyst extension-dev server carry in the rule names. */
const EXTENSION_DEV_PREFIX = 'mcp__nimbalyst-extension-dev__';

/** The same server as OpenCode names it: the server name, then one underscore. */
const OPENCODE_EXTENSION_DEV_PREFIX = 'nimbalyst-extension-dev_';

/**
 * The OpenCode tool table. The value is the rule name. A value of `null` means the tool
 * is denied outright: `execute` runs code, `batch` runs several tools at once, and
 * `invalid` is OpenCode's own error tool.
 */
export const OPENCODE_TOOL_TABLE: Readonly<Record<string, string | null>> = {
  bash: 'Bash',
  read: 'Read',
  glob: 'Glob',
  grep: 'Grep',
  edit: 'Edit',
  write: 'Write',
  task: 'Task',
  webfetch: 'WebFetch',
  todowrite: 'TodoWrite',
  websearch: 'WebSearch',
  skill: 'Skill',
  question: 'AskUserQuestion',
  // These three have no rule name of their own, so they keep their id.
  apply_patch: 'apply_patch',
  lsp: 'lsp',
  plan_exit: 'plan_exit',
  execute: null,
  batch: null,
  invalid: null,
};

/** The OpenCode tools whose file argument is called `filePath` (the rules read `file_path`). */
const FILE_PATH_TOOLS = new Set(['read', 'write', 'edit']);

/** True when the value is a plain object (not null, not an array). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Turns the tool call of one provider into the call that the harness rules read.
 *
 * Args:
 *     provider::string
 *         The provider id. `opencode` uses the table; any other provider keeps its names.
 *     toolName::string
 *         The tool name as the provider gave it.
 *     toolInput::unknown
 *         The input of the call as the provider gave it.
 *     cwd::string
 *         The working folder of the session.
 *
 * Returns:
 *     ToolCall | null
 *         The call to check. `null` means the harness must deny the call: an OpenCode
 *         tool that has no rule name and no underscore.
 */
export function normalizeToolCall(
  provider: string,
  toolName: string,
  toolInput: unknown,
  cwd: string,
): ToolCall | null {
  if (provider === 'opencode') return normalizeOpenCode(toolName, toolInput, cwd);

  // Codex hands the patch text of `apply_patch` over as `command`. Move it to `patchText`,
  // the field that OpenCode uses, so one reader finds the target files in both.
  if (toolName === 'apply_patch' && isRecord(toolInput) && typeof toolInput.command === 'string') {
    const { command, ...rest } = toolInput;
    return { tool: toolName, input: { ...rest, patchText: command }, cwd };
  }
  return { tool: toolName, input: toolInput, cwd };
}

/** The OpenCode half of `normalizeToolCall`. */
function normalizeOpenCode(id: string, input: unknown, cwd: string): ToolCall | null {
  // The table comes first, so `apply_patch` and `plan_exit` (which hold `_`) map as rows.
  if (Object.prototype.hasOwnProperty.call(OPENCODE_TOOL_TABLE, id)) {
    const name = OPENCODE_TOOL_TABLE[id];
    if (name === null) return null;
    if (FILE_PATH_TOOLS.has(id) && isRecord(input) && typeof input.filePath === 'string') {
      return { tool: name, input: { ...input, file_path: input.filePath }, cwd };
    }
    return { tool: name, input, cwd };
  }

  // An id that is not in the table and holds no underscore is not a tool we know.
  if (!id.includes('_')) return null;

  // An id with an underscore is the key of an MCP tool: the server name, `_`, the tool name.
  if (id.startsWith(OPENCODE_EXTENSION_DEV_PREFIX)) {
    return { tool: EXTENSION_DEV_PREFIX + id.slice(OPENCODE_EXTENSION_DEV_PREFIX.length), input, cwd };
  }
  return { tool: id, input, cwd };
}
