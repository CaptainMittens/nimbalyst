// @vitest-environment node
/**
 * Tests for the exact import of `settings.json` permissions and of known hooks.
 *
 * Each test calls `exactImport` or `knownHookRule` with plain data. No file,
 * screen or network is involved.
 */
import { describe, it, expect } from 'vitest';
import { evaluateToolCall } from '@nimbalyst/extension-sdk/harness';
import { exactImport } from '../import/exactImport';
import { knownHookRule } from '../import/knownHooks';
import { RuleSchema, parseHarness } from '../schema';
import type { Harness } from '../schema';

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

/** A tool call in the shape `evaluateToolCall` takes. */
type ToolCallShape = { tool: string; input: Record<string, unknown>; cwd: string };

/**
 * Builds a Bash tool call.
 *
 * Args:
 *     command::string
 *         The shell command.
 *
 * Returns:
 *     ToolCallShape
 *         The call.
 */
function bashCall(command: string): ToolCallShape {
  return { tool: 'Bash', input: { command }, cwd: '' };
}

/**
 * Builds a file tool call.
 *
 * Args:
 *     tool::string
 *         The tool name, such as `Read`.
 *     file_path::string
 *         The path of the file.
 *
 * Returns:
 *     ToolCallShape
 *         The call.
 */
function fileCall(tool: string, file_path: string): ToolCallShape {
  return { tool, input: { file_path }, cwd: '' };
}

/**
 * Wraps imported rules in a harness through the real `parseHarness`, so a rule the
 * schema refuses fails the test here.
 *
 * Args:
 *     rules::object[]
 *         The imported rules.
 *
 * Returns:
 *     Harness
 *         The typed harness.
 */
function harnessOf(rules: object[]): Harness {
  const result = parseHarness(JSON.stringify({ harness: 'imported', version: 1, rules }));
  expect(result.errors).toEqual([]);
  return result.harness!;
}

/** Checks that entries of a Claude settings file become harness rules. */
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
   * Checks that a Read or Edit entry keeps the reach it has in Claude Code (finding I8).
   * Claude Code reads these paths with gitignore rules, so a path with no slash, such as
   * `*.pem` or `.env`, matches at any depth. An `Edit` rule covers every built-in tool
   * that edits a file: Edit, Write, NotebookEdit and the legacy MultiEdit. The calls go
   * through `evaluateToolCall`, so the test checks the decision, not the stored text.
   *
   * Args:
   *     (none)
   */
  it('a slash-free Read or Edit path matches at any depth, and an Edit rule covers every edit tool', () => {
    const { rules, unsupported } = exactImport(settingsWith('deny', ['Read(*.pem)', 'Edit(.env)']));
    expect(unsupported).toEqual([]);
    const harness = harnessOf(rules);
    const decide = (call: ToolCallShape) => evaluateToolCall(harness, call, {}).decision;

    expect(decide(fileCall('Read', 'certs/key.pem'))).toBe('deny');
    expect(decide(fileCall('Read', 'key.pem'))).toBe('deny');
    expect(decide(fileCall('Write', '.env'))).toBe('deny');
    expect(decide(fileCall('Edit', 'app/.env'))).toBe('deny');
    expect(decide({ tool: 'NotebookEdit', input: { notebook_path: 'nb/.env' }, cwd: '' })).toBe('deny');
    expect(decide(fileCall('MultiEdit', 'app/.env'))).toBe('deny');
    // The rules stay narrow: another file name, or another tool, does not match.
    expect(decide(fileCall('Read', 'certs/key.txt'))).toBe('none');
    expect(decide(fileCall('Edit', 'app/.env.example'))).toBe('none');
    expect(decide(fileCall('Read', 'app/.env'))).toBe('none');
  });

  /**
   * Checks that a path with a slash keeps its text, so the depth rule for a slash-free
   * path does not change `secrets/**` or `src/components/**`.
   *
   * Args:
   *     (none)
   */
  it('a path with a slash is not changed', () => {
    const { rules } = exactImport(settingsWith('deny', ['Read(./secrets/**)', 'Read(src/*.ts)']));
    expect(rules.map((rule) => condition(rule).path)).toEqual(['secrets/**', 'src/*.ts']);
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

  /**
   * Checks that a quoted argument matches the command the checker sees. The checker
   * re-quotes each part, so the import has to write its pattern from the same text.
   *
   * Args:
   *     (none)
   */
  it('a Bash entry with a quoted argument matches the same command in the checker', () => {
    const { rules, unsupported } = exactImport(settingsWith('deny', ['Bash(git commit -m "wip")']));
    expect(unsupported).toEqual([]);
    expect(rules.length).toBe(1);
    expect(evaluateToolCall(harnessOf(rules), bashCall('git commit -m "wip"'), {}).decision).toBe('deny');
    expect(evaluateToolCall(harnessOf(rules), bashCall('git commit -m "other"'), {}).decision).toBe('none');
  });

  /**
   * Checks that a bare `*` in a Bash argument, other than the trailing `:*`, goes to
   * `unsupported` and makes no rule (ruling R13).
   *
   * Args:
   *     entry::string
   *         The settings entry.
   */
  it.each([['Bash(npm run *)'], ['Bash(*)'], ['Bash(npm run *:*)'], ['Bash(git * main)']])(
    'a bare star in a Bash argument is unsupported: %s',
    (entry) => {
      const result = exactImport(settingsWith('deny', [entry]));
      expect(result.rules).toEqual([]);
      expect(result.unsupported).toEqual([`permissions.deny: ${entry}`]);
    },
  );

  /**
   * Checks that a Bash argument that holds more than one command, or a pipe, a
   * background `&` or a sub-shell, goes to `unsupported`. The checker splits such a
   * command into parts, so a pattern made from the whole text could never match, and
   * a pattern made from the first part alone would widen the rule.
   *
   * Args:
   *     entry::string
   *         The settings entry.
   */
  it.each([['Bash(git status && ls)'], ['Bash(cat x | grep:*)'], ['Bash(make &)'], ['Bash((cd a))']])(
    'a Bash argument with more than one part is unsupported: %s',
    (entry) => {
      const result = exactImport(settingsWith('deny', [entry]));
      expect(result.rules).toEqual([]);
      expect(result.unsupported).toEqual([`permissions.deny: ${entry}`]);
    },
  );

  /**
   * Checks that a path entry anchored at home, at the filesystem root or at the
   * workspace root with `/` goes to `unsupported`, and so does a path that is empty
   * after the leading `./` is cut (ruling R13).
   *
   * Args:
   *     entry::string
   *         The settings entry.
   */
  it.each([['Read(~/.ssh/**)'], ['Read(//etc/**)'], ['Read(/src/**)'], ['Edit(/src/a.ts)'], ['Read(./)']])(
    'an anchored or empty path entry is unsupported: %s',
    (entry) => {
      const result = exactImport(settingsWith('deny', [entry]));
      expect(result.rules).toEqual([]);
      expect(result.unsupported).toEqual([`permissions.deny: ${entry}`]);
    },
  );

  /**
   * Checks that one non-text item does not drop the whole list: the text items stay and
   * the bad item is named in `unsupported` with its index.
   *
   * Args:
   *     (none)
   */
  it('one non-string item keeps the other entries and is named in unsupported', () => {
    const result = exactImport({ permissions: { deny: ['Bash(rm:*)', null, 'Bash(dd:*)'] } });
    expect(result.rules.map((rule) => rule.id)).toEqual(['settings-deny-1', 'settings-deny-2']);
    expect(result.unsupported).toEqual(['permissions.deny[1]: null']);
    const objects = exactImport({ permissions: { ask: [{ tool: 'Bash' }, 7] } });
    expect(objects.rules).toEqual([]);
    expect(objects.unsupported).toEqual(['permissions.ask[0]: {"tool":"Bash"}', 'permissions.ask[1]: 7']);
  });

  /**
   * Checks that an `mcp__server__tool` name with a `*` glob becomes a tool glob.
   *
   * Args:
   *     (none)
   */
  it('an mcp tool name with a star glob becomes a tool condition', () => {
    const { rules, unsupported } = exactImport(
      settingsWith('allow', ['mcp__github__*', 'mcp__github__create_*', 'mcp__*']),
    );
    expect(rules.map((rule) => condition(rule))).toEqual([
      { tool: 'mcp__github__*' },
      { tool: 'mcp__github__create_*' },
    ]);
    expect(unsupported).toEqual(['permissions.allow: mcp__*']);
  });

  /**
   * Checks the whole path: every rule that `exactImport` returns for a mixed settings
   * object goes through `evaluateToolCall` and fires on a call that the entry names,
   * with the decision of its list. Each call matches exactly one rule, so the decision
   * priority cannot hide a rule.
   *
   * Args:
   *     (none)
   */
  it('every imported rule fires in the checker on a call that matches its entry', () => {
    const cases: { list: 'deny' | 'ask' | 'allow'; entry: string; call: ToolCallShape; ctx?: { workspaceRoot: string } }[] = [
      { list: 'deny', entry: 'Bash(rm -rf:*)', call: bashCall('rm -rf /tmp/x') },
      { list: 'deny', entry: 'Bash(git commit -m "wip")', call: bashCall('git commit -m "wip"') },
      { list: 'deny', entry: 'Read(./secrets/**)', call: fileCall('Read', 'secrets/a.txt') },
      { list: 'deny', entry: 'Read(.env)', call: fileCall('Read', '/w/.env'), ctx: { workspaceRoot: '/w' } },
      { list: 'deny', entry: 'mcp__github', call: { tool: 'mcp__github__create_issue', input: {}, cwd: '' } },
      { list: 'ask', entry: 'Bash(git status)', call: bashCall('git status') },
      { list: 'ask', entry: 'Write(src/**)', call: fileCall('Write', 'src/a.ts') },
      { list: 'allow', entry: 'Edit', call: fileCall('Edit', 'docs/a.md') },
      { list: 'allow', entry: 'mcp__slack__post', call: { tool: 'mcp__slack__post', input: {}, cwd: '' } },
      { list: 'allow', entry: 'mcp__linear__*', call: { tool: 'mcp__linear__get', input: {}, cwd: '' } },
      { list: 'allow', entry: 'Bash(npm:*)', call: bashCall('npm i') },
    ];
    const settings = { permissions: { deny: [] as string[], ask: [] as string[], allow: [] as string[] } };
    for (const { list, entry } of cases) settings.permissions[list].push(entry);
    const { rules, unsupported } = exactImport(settings);
    expect(unsupported).toEqual([]);
    expect(rules.length).toBe(cases.length);
    const harness = harnessOf(rules);
    for (const [index, { list, entry, call, ctx }] of cases.entries()) {
      const result = evaluateToolCall(harness, call, ctx ?? {});
      expect({ entry, decision: result.decision, ruleId: result.ruleId }).toEqual({
        entry,
        decision: list,
        ruleId: rules[index].id,
      });
    }
  });
});

/** The two hook file names that have a ready rule. */
const KNOWN_HOOK_NAMES = ['model-gate-git.py', 'pretool-plan-gate.sh'];

/** Checks that the names of known hooks map to ready-made rules. */
describe('knownHookRule', () => {
  /**
   * Checks that each known hook name maps to the rule with the expected id.
   *
   * Args:
   *     (none)
   */
  it('maps the two known hooks to their rule ids', () => {
    expect(knownHookRule('model-gate-git.py')?.id).toBe('only-opus-git');
    expect(knownHookRule('pretool-plan-gate.sh')?.id).toBe('plan-before-edit');
  });

  /**
   * Checks that an unknown name, and a name from the object chain, give `undefined`.
   *
   * Args:
   *     (none)
   */
  it('gives undefined for an unknown name and for constructor', () => {
    expect(knownHookRule('other-hook.sh')).toBeUndefined();
    expect(knownHookRule('constructor')).toBeUndefined();
    expect(knownHookRule('__proto__')).toBeUndefined();
  });

  /**
   * Checks that a returned rule is a copy: a change to it does not reach the next lookup.
   *
   * Args:
   *     (none)
   */
  it('returns a copy, so a change to it does not reach the next lookup', () => {
    const first = knownHookRule('model-gate-git.py')!;
    const before = structuredClone(first);
    first.reason = 'changed by a caller';
    const second = knownHookRule('model-gate-git.py')!;
    expect(second).not.toBe(first);
    expect(second).toEqual(before);
  });

  /**
   * Checks that each known hook gives the exact rule written out below (finding M6), and
   * that the rule passes the rule schema. The expected rules are plain data in this test,
   * not read from the `lead-and-children` template. `knownHookRule` reads the template
   * too, so a comparison with the template could never fail. A wrong edit of the
   * template text or of `knownHooks.ts` now fails here.
   *
   * Args:
   *     (none)
   */
  it('each known hook gives the exact rule written out in this test', () => {
    const gitOptions =
      '(?:\\s+(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path)\\s+\\S+' +
      '|\\s+-\\S*)*';
    const expected: Record<string, unknown> = {
      'model-gate-git.py': {
        id: 'only-opus-git',
        when: 'before-tool',
        if: {
          tool: 'Bash',
          command: `^git${gitOptions}\\s+(?:commit|push|merge|rebase|tag|cherry-pick|revert|am)\\b`,
          role_not: ['lead', 'ship'],
        },
        then: 'deny',
        reason: 'Only the lead or ship role may commit, push or merge. Hand the git step to your lead.',
        strength: 'wall',
      },
      'pretool-plan-gate.sh': {
        id: 'plan-before-edit',
        when: 'before-tool',
        if: { tool: ['Edit', 'Write'], phase_before: 'build' },
        then: 'deny',
        reason: 'State the plan and get it approved before you edit.',
        strength: 'wall',
      },
    };
    expect(Object.keys(expected)).toEqual(KNOWN_HOOK_NAMES);
    for (const name of KNOWN_HOOK_NAMES) {
      const rule = knownHookRule(name)!;
      expect(rule).toEqual(expected[name]);
      expect(RuleSchema.safeParse(rule).success).toBe(true);
    }
  });
});
