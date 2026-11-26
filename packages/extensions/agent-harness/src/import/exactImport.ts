/**
 * Turns the permission lists of a Claude Code `settings.json` into harness rules.
 *
 * Each entry of `permissions.deny`, `permissions.ask` and `permissions.allow` that has
 * a clear meaning becomes one `before-tool` rule. An entry with no clear meaning goes
 * to a separate list, so the caller can tell the user.
 *
 * The pattern map is written by hand: no library reads Claude Code permission
 * strings outside the Claude Code program. A Bash argument goes through the SDK
 * `splitOnShellOperators` first, so the pattern is built from the same text the rule
 * checker sees when it tests a command.
 */
import { splitOnShellOperators } from '@nimbalyst/extension-sdk/shell-split';
import { BARE_OPERATORS, SHELL_WORD, splitCommandParts } from '../evaluate';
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
 * text goes through `splitOnShellOperators` first, so a quoted argument reads the way
 * the checker reads the command.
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
  if (splitCommandParts(body).length !== 1) return null;
  const [text = ''] = splitOnShellOperators(body);
  if (text.trim() === '') return null;
  if ((text.match(SHELL_WORD) ?? []).some((word) => BARE_OPERATORS.has(word))) return null;
  return { tool: 'Bash', command: isPrefix ? `^${escapeRegex(text)}(\\s|$)` : `^${escapeRegex(text)}$` };
}

/**
 * Maps the argument of a `Read(...)`, `Edit(...)` or `Write(...)` entry to a path glob.
 * A path anchored with `~/`, `//` or `/` has no workspace-relative form, and an empty
 * path matches nothing useful, so both give null (ruling R13). A leading `./` is cut.
 *
 * Args:
 *     tool::string
 *         The tool name: `Read`, `Edit` or `Write`.
 *     argument::string
 *         The text between the brackets, such as `./secrets/**`.
 *
 * Returns:
 *     Record<string, string> | null
 *         The condition, or null when the argument has no mapping.
 */
function pathCondition(tool: string, argument: string): Record<string, string> | null {
  if (argument.startsWith('~/') || argument.startsWith('/')) return null;
  const path = argument.startsWith('./') ? argument.slice(2) : argument;
  return path === '' ? null : { tool, path };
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
 *     Record<string, string> | null
 *         The condition, or null when the entry has no mapping.
 */
function conditionFor(entry: string): Record<string, string> | null {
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
