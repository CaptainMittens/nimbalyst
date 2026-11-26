/**
 * Turns the permission lists of a Claude Code `settings.json` into harness rules.
 *
 * Each entry of `permissions.deny`, `permissions.ask` and `permissions.allow` that has
 * a clear meaning becomes one `before-tool` rule. An entry with no clear meaning goes
 * to a separate list, so the caller can tell the user.
 *
 * The pattern map is written by hand: no library reads Claude Code permission
 * strings outside the Claude Code program.
 */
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
 * Maps one permission entry to the `if` condition of a rule.
 *
 * Args:
 *     entry::string
 *         The entry text, such as `Bash(rm -rf:*)`, `Edit` or `mcp__github`.
 *
 * Returns:
 *     Record<string, string> | null
 *         The condition, or null when the entry has no mapping.
 */
function conditionFor(entry: string): Record<string, string> | null {
  const bare = /^[\w-]+$/.exec(entry);
  if (bare) {
    if (!entry.startsWith('mcp__')) return { tool: entry };
    // `mcp__server` has no second `__`, so it names a whole server.
    return entry.includes('__', 'mcp__'.length) ? { tool: entry } : { tool: `${entry}__*` };
  }
  const call = /^(\w+)\((.+)\)$/s.exec(entry);
  if (!call) return null;
  const [, tool, argument] = call;
  if (tool === 'Bash') {
    if (argument.endsWith(':*')) {
      const prefix = argument.slice(0, -2);
      return prefix === '' ? null : { tool, command: `^${escapeRegex(prefix)}(\\s|$)` };
    }
    return { tool, command: `^${escapeRegex(argument)}$` };
  }
  if (tool === 'Read' || tool === 'Edit' || tool === 'Write') {
    return { tool, path: argument.startsWith('./') ? argument.slice(2) : argument };
  }
  return null;
}

/**
 * Reads the permission lists of a settings value and makes one rule for each entry
 * that has a mapping. A settings value with no `permissions`, or a list that is not
 * an array of text, gives no rules and does not throw.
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
    if (!Array.isArray(entries) || !entries.every((entry) => typeof entry === 'string')) continue;
    let count = 0;
    for (const entry of entries as string[]) {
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
