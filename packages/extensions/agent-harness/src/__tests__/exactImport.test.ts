// @vitest-environment node
/**
 * Tests for the exact import of `settings.json` permissions and of known hooks.
 *
 * Each test calls `exactImport` or reads `KNOWN_HOOK_RULES` with plain data. No file,
 * screen or network is involved.
 */
import { describe, it, expect } from 'vitest';
import { exactImport } from '../import/exactImport';
import { KNOWN_HOOK_RULES } from '../import/knownHooks';
import { RuleSchema, parseHarness } from '../schema';
import { TEMPLATES } from '../templates';

/**
 * Builds a settings object with one permission list.
 *
 * Args:
 *     list::'deny' | 'ask' | 'allow'
 *         The name of the permission list.
 *     entries::string[]
 *         The entries of the list.
 *
 * Returns:
 *     unknown
 *         A settings object such as `{ permissions: { deny: [...] } }`.
 */
function settingsWith(list: 'deny' | 'ask' | 'allow', entries: string[]): unknown {
  return { permissions: { [list]: entries } };
}

/**
 * Reads the `if` map of a rule as a plain record, so a test can read `command`,
 * `tool` and `path` without a type error.
 *
 * Args:
 *     rule::{ if: unknown }
 *         The rule to read.
 *
 * Returns:
 *     Record<string, unknown>
 *         The `if` map of the rule.
 */
function condition(rule: { if: unknown }): Record<string, unknown> {
  return rule.if as Record<string, unknown>;
}

describe('exactImport', () => {
  /**
   * Checks a `Bash(prefix:*)` deny entry: every field of the rule (spec criterion 6).
   *
   * Args:
   *     (none)
   */
  it('a Bash prefix entry becomes a deny wall with a word-boundary regex', () => {
    const { rules, unsupported } = exactImport(settingsWith('deny', ['Bash(rm -rf:*)']));
    expect(unsupported).toEqual([]);
    expect(rules.length).toBe(1);
    expect(rules[0]).toMatchObject({
      id: 'settings-deny-1',
      when: 'before-tool',
      then: 'deny',
      strength: 'wall',
      source: 'settings.json',
      reason: 'Imported from settings.json permissions.deny: Bash(rm -rf:*)',
    });
    expect(condition(rules[0]).command).toBe('^rm -rf(\\s|$)');
    expect(condition(rules[0]).tool).toBe('Bash');
  });

  /**
   * Checks that the prefix regex matches the command and not a longer word.
   *
   * Args:
   *     (none)
   */
  it('the regex matches rm -rf /tmp/x and not rm -rfx', () => {
    const { rules } = exactImport(settingsWith('deny', ['Bash(rm -rf:*)']));
    const regex = new RegExp(condition(rules[0]).command as string);
    expect(regex.test('rm -rf /tmp/x')).toBe(true);
    expect(regex.test('rm -rfx')).toBe(false);
  });

  /**
   * Checks the word boundary for a short prefix: `npm` and `npm i` match, `npmrc` does not.
   *
   * Args:
   *     (none)
   */
  it('Bash(npm:*) matches npm and npm i but never npmrc', () => {
    const { rules } = exactImport(settingsWith('deny', ['Bash(npm:*)']));
    const regex = new RegExp(condition(rules[0]).command as string);
    expect(regex.test('npm')).toBe(true);
    expect(regex.test('npm i')).toBe(true);
    expect(regex.test('npmrc')).toBe(false);
  });

  /**
   * Checks that a special character in a prefix matches only itself.
   *
   * Args:
   *     (none)
   */
  it('a dot in a prefix is escaped so it matches only a dot', () => {
    const { rules } = exactImport(settingsWith('deny', ['Bash(./run.sh:*)']));
    const regex = new RegExp(condition(rules[0]).command as string);
    expect(regex.test('./run.sh now')).toBe(true);
    expect(regex.test('./runXsh now')).toBe(false);
  });

  /**
   * Checks that an exact Bash entry is anchored at both ends.
   *
   * Args:
   *     (none)
   */
  it('an exact Bash entry anchors both ends', () => {
    const { rules } = exactImport(settingsWith('deny', ['Bash(git status)']));
    expect(condition(rules[0]).command).toBe('^git status$');
    expect(condition(rules[0]).tool).toBe('Bash');
  });

  /**
   * Checks the three tool-name shapes: a whole mcp server, one mcp tool, a plain tool.
   *
   * Args:
   *     (none)
   */
  it('a whole-server mcp entry becomes a glob', () => {
    const { rules } = exactImport(settingsWith('allow', ['mcp__github', 'mcp__github__create_issue', 'Edit']));
    expect(rules.map((rule) => condition(rule))).toEqual([
      { tool: 'mcp__github__*' },
      { tool: 'mcp__github__create_issue' },
      { tool: 'Edit' },
    ]);
  });

  /**
   * Checks that a Read glob loses a leading `./`.
   *
   * Args:
   *     (none)
   */
  it('Read glob entries drop a leading ./', () => {
    const { rules } = exactImport(settingsWith('deny', ['Read(./secrets/**)']));
    expect(condition(rules[0]).path).toBe('secrets/**');
    expect(condition(rules[0]).tool).toBe('Read');
  });

  /**
   * Checks that an entry with no mapping goes to `unsupported` and makes no rule.
   *
   * Args:
   *     (none)
   */
  it('an unsupported entry goes to unsupported', () => {
    const result = exactImport({ permissions: { deny: ['WebFetch(domain:x.com)'] } });
    expect(result.rules.length).toBe(0);
    expect(result.unsupported.length).toBe(1);
    expect(result.unsupported[0]).toContain('WebFetch(domain:x.com)');
  });

  /**
   * Checks that ids count from 1 in each list, and that `then` equals the list name.
   *
   * Args:
   *     (none)
   */
  it('ids count from 1 per list', () => {
    const { rules } = exactImport({
      permissions: { deny: ['Bash(rm:*)', 'Bash(dd:*)'], ask: ['Bash(curl:*)'] },
    });
    expect(rules.map((rule) => [rule.id, rule.then])).toEqual([
      ['settings-deny-1', 'deny'],
      ['settings-deny-2', 'deny'],
      ['settings-ask-1', 'ask'],
    ]);
  });

  /**
   * Checks that every rule an import makes passes the harness rule schema.
   *
   * Args:
   *     (none)
   */
  it('every imported rule passes RuleSchema', () => {
    const { rules } = exactImport({
      permissions: {
        deny: ['Bash(rm -rf:*)', 'Read(./secrets/**)', 'mcp__github'],
        ask: ['Bash(git status)', 'Write(src/**)'],
        allow: ['Edit', 'mcp__github__create_issue', 'Bash(npm:*)'],
      },
    });
    expect(rules.length).toBe(8);
    for (const rule of rules) expect(RuleSchema.safeParse(rule).success).toBe(true);
  });

  /**
   * Checks Review Focus 5: a settings value of the wrong shape gives no rule and no throw.
   *
   * Args:
   *     input::unknown
   *         The settings value to import.
   */
  it.each([[{}], [null], ['x'], [{ permissions: { deny: 'Bash(rm:*)' } }]])(
    'a settings object with no permissions or a non-list value gives 0 rules and does not throw: %j',
    (input) => {
      expect(exactImport(input)).toEqual({ rules: [], unsupported: [] });
    },
  );
});

describe('KNOWN_HOOK_RULES', () => {
  /**
   * Checks that each known hook name maps to the rule with the expected id.
   *
   * Args:
   *     (none)
   */
  it('maps the two known hooks to their rule ids', () => {
    expect(KNOWN_HOOK_RULES['model-gate-git.py'].id).toBe('only-opus-git');
    expect(KNOWN_HOOK_RULES['pretool-plan-gate.sh'].id).toBe('plan-before-edit');
  });

  /**
   * Checks that each stored rule equals the rule of the same id in the
   * `lead-and-children` template, and passes the rule schema.
   *
   * Args:
   *     (none)
   */
  it('each stored rule equals the same rule in the lead-and-children template', () => {
    const template = TEMPLATES.find((t) => t.name === 'lead-and-children')!;
    const templateRules = parseHarness(template.text).harness!.rules!;
    for (const rule of Object.values(KNOWN_HOOK_RULES)) {
      expect(rule).toEqual(templateRules.find((r) => r.id === rule.id));
      expect(RuleSchema.safeParse(rule).success).toBe(true);
    }
  });
});
