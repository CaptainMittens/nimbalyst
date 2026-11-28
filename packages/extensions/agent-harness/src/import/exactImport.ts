/**
 * Turns the permission lists of a Claude Code `settings.json` into harness rules.
 *
 * Each entry of `permissions.deny`, `permissions.ask` and `permissions.allow` that has
 * a clear meaning becomes one `before-tool` rule. An entry with no clear meaning goes
 * to a separate list, so the caller can tell the user.
 *
 * The pattern map is written by hand: no library reads Claude Code permission
 * strings outside the Claude Code program. A Bash argument goes through the checker's
 * own `splitCommandParts` first, so the pattern is built from the same text the rule
 * checker sees when it tests a command.
 */
import { splitCommandParts } from '@nimbalyst/extension-sdk/harness';
import type { Rule } from '../schema';

/** The three permission lists, in the order the import reads them. */
const LISTS = ['deny', 'ask', 'allow'] as const;

/** One of the three list names. */
type ListName = (typeof LISTS)[number];

/** What `exactImport` gives back. */
export interface ExactImportResult {
  /** The rules made from entries with a clear meaning. */
  rules: Rule[];
  /** One line for each entry that has no mapping, naming its list and its text. */
  unsupported: string[];
}

/**
 * Escapes the characters that mean something in a regular expression, so the text
 * matches only itself. `RegExp.escape` is not used because this repo does not pin Node.
 *
 * Args:
 *     s::string
 *         The plain text to escape.
 *
 * Returns:
 *     string
 *         The text with a backslash before each special character.
 */
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Maps the argument of a `Bash(...)` entry to a command pattern. A bare `*` anywhere
 * except the trailing `:*` has no exact mapping, so it gives null (ruling R13). The
 * text goes through `splitCommandParts` first, which keeps the argument as typed, so
 * the pattern matches the command the way the user wrote it.
 *
 * An argument that is not exactly one command also gives null. The checker cuts a
 * command at `&&`, `||`, `;`, a new line, `|`, `|&`, `&`, `(` and `)`, and tests each
 * part alone (`splitCommandParts`). A pattern made from the whole text could never
 * match, and a pattern made from the first part alone would be wider than the entry.
 * So the argument must give one part, and no bare `|`, `|&`, `&`, `(` or `)` may be
 * left in it.
 *
 * Args:
 *     argument::string
 *         The text between the brackets, such as `rm -rf:*` or `git status`.
 *
 * Returns:
 *     Record<string, string> | null
 *         The condition, or null when the argument has no mapping.
 */
function bashCondition(argument: string): Record<string, string> | null {
  const isPrefix = argument.endsWith(':*');
  const body = isPrefix ? argument.slice(0, -2) : argument;
  if (body.includes('*')) return null;
  // One part that equals the argument means no operator cut it. This is the same split
  // that the checker applies to a command, so the pattern matches the command as typed.
  const parts = splitCommandParts(body);
  if (parts.length !== 1 || parts[0] !== body.trim()) return null;
  const text = parts[0];
  return { tool: 'Bash', command: isPrefix ? `^${escapeRegex(text)}(\\s|$)` : `^${escapeRegex(text)}$` };
}

/**
 * The built-in tools that an `Edit(...)` rule covers. The Claude Code permission page
 * says: "`Edit` rules apply to all built-in tools that edit files", and names `Write`,
 * `NotebookEdit` and the legacy `MultiEdit` (https://code.claude.com/docs/en/permissions
 * and https://code.claude.com/docs/en/tools-reference).
 */
const EDIT_TOOLS = ['Edit', 'Write', 'NotebookEdit', 'MultiEdit'];

/**
 * Maps the argument of a `Read(...)`, `Edit(...)` or `Write(...)` entry to a path glob.
 * A path anchored with `~/`, `//` or `/` has no workspace-relative form, and an empty
 * path matches nothing useful, so both give null (ruling R13). A leading `./` is cut.
 *
 * Claude Code reads these paths with gitignore rules, so a path with no slash, such as
 * `*.pem` or `.env`, matches at any depth. `minimatch` matches such a glob only in the
 * top folder, so the glob gets a leading any-folder part, written `**` and a slash
 * (finding I8). A path with a slash keeps its text.
 *
 * An `Edit(...)` entry covers every built-in edit tool (`EDIT_TOOLS`), so its rule
 * lists them all. A `Read(...)` or `Write(...)` entry keeps its own tool. The docs say a
 * `Read` rule also covers Grep and Glob on a best-effort basis. Those two tools give a
 * search folder, not a file path, so a file glob cannot judge them and they are not
 * listed.
 *
 * Args:
 *     tool::string
 *         The tool name: `Read`, `Edit` or `Write`.
 *     argument::string
 *         The text between the brackets, such as `./secrets/**` or `*.pem`.
 *
 * Returns:
 *     Record<string, string | string[]> | null
 *         The condition, or null when the argument has no mapping.
 */
function pathCondition(tool: string, argument: string): Record<string, string | string[]> | null {
  if (argument.startsWith('~/') || argument.startsWith('/')) return null;
  const relative = argument.startsWith('./') ? argument.slice(2) : argument;
  if (relative === '') return null;
  const path = relative.includes('/') ? relative : `**/${relative}`;
  return { tool: tool === 'Edit' ? [...EDIT_TOOLS] : tool, path };
}

/**
 * Maps one permission entry to the `if` condition of a rule.
 *
 * Args:
 *     entry::string
 *         The entry text, such as `Bash(rm -rf:*)`, `Edit`, `mcp__github` or
 *         `mcp__github__*`.
 *
 * Returns:
 *     Record<string, string | string[]> | null
 *         The condition, or null when the entry has no mapping.
 */
function conditionFor(entry: string): Record<string, string | string[]> | null {
  if (/^mcp__[\w-]+__[\w*-]+$/.test(entry)) return { tool: entry };
  if (/^[\w-]+$/.test(entry)) {
    // `mcp__server` has no second `__`, so it names a whole server.
    const wholeServer = entry.startsWith('mcp__') && !entry.includes('__', 'mcp__'.length);
    return { tool: wholeServer ? `${entry}__*` : entry };
  }
  const call = /^(\w+)\((.+)\)$/s.exec(entry);
  if (!call) return null;
  const [, tool, argument] = call;
  if (tool === 'Bash') return bashCondition(argument);
  if (tool === 'Read' || tool === 'Edit' || tool === 'Write') return pathCondition(tool, argument);
  return null;
}

/**
 * Writes a list item that is not text as a short string for an `unsupported` line.
 *
 * Args:
 *     item::unknown
 *         The item. A parsed `settings.json` holds only JSON values, so it has no cycle.
 *
 * Returns:
 *     string
 *         JSON text for an object or array, else the plain string of the value.
 */
function describeItem(item: unknown): string {
  return typeof item === 'object' && item !== null ? JSON.stringify(item) : String(item);
}

/**
 * Reads the permission lists of a settings value and makes one rule for each entry
 * that has a mapping. A settings value with no `permissions`, or a list that is not
 * an array, gives no rules and does not throw. An item that is not text is named in
 * `unsupported` as `permissions.<list>[<i>]: <item>`; the other items still count.
 *
 * Ids are `settings-<list>-<n>`. The number counts the rules made from that list,
 * starting at 1, so an unsupported entry leaves no gap.
 *
 * Args:
 *     settings::unknown
 *         The parsed content of a `settings.json` file. Any value is allowed.
 *
 * Returns:
 *     ExactImportResult
 *         The rules, and one line for each entry that has no mapping.
 */
export function exactImport(settings: unknown): ExactImportResult {
  const rules: Rule[] = [];
  const unsupported: string[] = [];
  const permissions =
    typeof settings === 'object' && settings !== null
      ? (settings as { permissions?: unknown }).permissions
      : undefined;
  if (typeof permissions !== 'object' || permissions === null) return { rules, unsupported };

  for (const list of LISTS) {
    const entries = (permissions as Record<ListName, unknown>)[list];
    if (!Array.isArray(entries)) continue;
    let count = 0;
    for (const [index, entry] of entries.entries()) {
      if (typeof entry !== 'string') {
        unsupported.push(`permissions.${list}[${index}]: ${describeItem(entry)}`);
        continue;
      }
      const condition = conditionFor(entry);
      if (!condition) {
        unsupported.push(`permissions.${list}: ${entry}`);
        continue;
      }
      count += 1;
      rules.push({
        id: `settings-${list}-${count}`,
        when: 'before-tool',
        if: condition,
        then: list,
        reason: `Imported from settings.json permissions.${list}: ${entry}`,
        strength: 'wall',
        source: 'settings.json',
      });
    }
  }
  return { rules, unsupported };
}
