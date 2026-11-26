// @vitest-environment node
/**
 * Tests for the rule checker `evaluateToolCall`.
 *
 * Each test builds a harness from a starter template or from a small inline object,
 * feeds the checker one tool call, and checks the decision, the rule id and the
 * skipped list. No screen and no real session is involved.
 */
import { describe, expect, it } from 'vitest';
import { evaluateToolCall } from '../evaluate';
import { parseHarness } from '../schema';
import type { Harness } from '../schema';
import { TEMPLATES } from '../templates';

/**
 * Reads one starter template into a typed harness.
 *
 * Args:
 *     name::string
 *         The template name, such as `lead-and-children`.
 *
 * Returns:
 *     Harness
 *         The typed harness. Throws a type error at run time if the template is broken.
 */
const load = (name: string): Harness => parseHarness(TEMPLATES.find((t) => t.name === name)!.text).harness!;

/** The lead-and-children template, used by most tests. */
const LEAD = load('lead-and-children');

/**
 * Builds a small harness from a list of rule objects. JSON is valid YAML, so the
 * real `parseHarness` reads it and checks it.
 *
 * Args:
 *     rules::object[]
 *         The rules, in file order.
 *     extra::Record<string, unknown>
 *         More top-level keys, such as `phases` or `roles`.
 *
 * Returns:
 *     Harness
 *         The typed harness.
 */
function make(rules: object[], extra: Record<string, unknown> = {}): Harness {
  const result = parseHarness(JSON.stringify({ harness: 'demo', version: 1, ...extra, rules }));
  expect(result.errors).toEqual([]);
  return result.harness!;
}

/**
 * Builds one `before-tool` rule with a short reason.
 *
 * Args:
 *     id::string
 *         The rule id.
 *     cond::Record<string, unknown>
 *         The `if` condition.
 *     then::string
 *         The `then` value, such as `deny`.
 *     strength::string
 *         The strength, such as `wall`.
 *
 * Returns:
 *     object
 *         The rule as a plain object.
 */
const rule = (id: string, cond: Record<string, unknown>, then = 'deny', strength = 'wall') => ({
  id, when: 'before-tool', if: cond, then, reason: `why ${id}`, strength,
});

/**
 * Builds a Bash tool call.
 *
 * Args:
 *     command::string
 *         The shell command.
 *
 * Returns:
 *     { tool: string; input: Record<string, unknown> }
 *         The call.
 */
const bash = (command: string) => ({ tool: 'Bash', input: { command } });

describe('evaluateToolCall with the lead-and-children template', () => {
  /** Checks that a force-push chained after another command is still denied (criterion 3). */
  it('a chained force-push is a deny', () => {
    const result = evaluateToolCall(LEAD, bash('ls && git push --force origin main'), {});
    expect(result.decision).toBe('deny');
    expect(result.ruleId).toBe('no-force-push');
  });

  /** Checks that a builder may not commit. */
  it('git commit by a builder is a deny', () => {
    const result = evaluateToolCall(LEAD, bash('git commit -m x'), { role: 'builder' });
    expect(result.decision).toBe('deny');
    expect(result.ruleId).toBe('only-opus-git');
  });

  /** Checks that the lead may commit. */
  it('git commit by the lead is none', () => {
    expect(evaluateToolCall(LEAD, bash('git commit -m x'), { role: 'lead' }).decision).toBe('none');
  });

  /** Checks that an unknown role skips the role rule and does not match it. */
  it('git commit with no role is none and skips the rule', () => {
    const result = evaluateToolCall(LEAD, bash('git commit -m x'), {});
    expect(result.decision).toBe('none');
    expect(result.skipped).toEqual([{ ruleId: 'only-opus-git', why: 'role not known' }]);
  });

  /** Checks that an unknown phase skips the phase rule and does not match it. */
  it('Edit with no phase is none and skips plan-before-edit', () => {
    const result = evaluateToolCall(LEAD, { tool: 'Edit', input: { file_path: 'src/a.ts' } }, {});
    expect(result.decision).toBe('none');
    expect(result.skipped).toEqual([{ ruleId: 'plan-before-edit', why: 'phase not known' }]);
  });

  /** Checks that an edit before the build phase is denied. */
  it('Edit in phase design is a deny', () => {
    const result = evaluateToolCall(LEAD, { tool: 'Edit', input: { file_path: 'src/a.ts' } }, { phase: 'design' });
    expect(result.decision).toBe('deny');
    expect(result.ruleId).toBe('plan-before-edit');
  });

  /** Checks that an edit in the build phase passes the phase rule. */
  it('Edit in phase build is none', () => {
    const result = evaluateToolCall(LEAD, { tool: 'Edit', input: { file_path: 'src/a.ts' } }, { phase: 'build' });
    expect(result.decision).toBe('none');
    expect(result.skipped).toEqual([]);
  });

  /** Checks that an agent may not write a harness file. */
  it('Write to a harness file is a deny', () => {
    const call = { tool: 'Write', input: { file_path: '/w/.nimbalyst/harnesses/x.harness' } };
    const result = evaluateToolCall(LEAD, call, { workspaceRoot: '/w' });
    expect(result.decision).toBe('deny');
    expect(result.ruleId).toBe('protect-harness');
  });

  /** Checks Review Focus 1 on the checker side: odd commands never throw. */
  it('a tool call with no command or a non-string command never throws', () => {
    for (const input of [{}, { command: 42 }]) {
      expect(evaluateToolCall(LEAD, { tool: 'Bash', input }, {}).decision).toBe('none');
    }
  });

  /** Checks that text inside quotes is one part, so a quoted operator does not split a command. */
  it('a quoted operator does not split a command', () => {
    expect(evaluateToolCall(LEAD, bash('echo "a && git push --force"'), {}).decision).toBe('none');
  });
});

describe('evaluateToolCall priority', () => {
  /** Checks that a deny wall beats an ask wall that matches as well. */
  it('a curl beats ask-every-shell', () => {
    const untrusted = load('untrusted-repo');
    const curl = evaluateToolCall(untrusted, bash('curl x'), {});
    expect(curl.decision).toBe('deny');
    expect(curl.ruleId).toBe('no-downloads');
    const ls = evaluateToolCall(untrusted, bash('ls'), {});
    expect(ls.decision).toBe('ask');
    expect(ls.ruleId).toBe('ask-every-shell');
  });

  /** Checks that an allow wall listed first never hides a deny wall listed second. */
  it('an allow wall never hides a deny wall', () => {
    const harness = make([
      rule('allow-git', { tool: 'Bash', command: '^git' }, 'allow'),
      rule('deny-push', { tool: 'Bash', command: '^git push' }, 'deny'),
    ]);
    const result = evaluateToolCall(harness, bash('git push'), {});
    expect(result.decision).toBe('deny');
    expect(result.ruleId).toBe('deny-push');
  });

  /** Checks that an allow wall alone gives allow, and an ask wall beats it. */
  it('an ask wall beats an allow wall, and an allow wall alone allows', () => {
    const harness = make([
      rule('allow-git', { tool: 'Bash', command: '^git' }, 'allow'),
      rule('ask-push', { tool: 'Bash', command: '^git push' }, 'ask'),
    ]);
    expect(evaluateToolCall(harness, bash('git push'), {}).ruleId).toBe('ask-push');
    const alone = evaluateToolCall(harness, bash('git status'), {});
    expect(alone.decision).toBe('allow');
    expect(alone.ruleId).toBe('allow-git');
  });

  /** Checks the D4 table: deny or ask at warn strength gives warn, at log strength gives log. */
  it('a deny at warn strength gives warn, and at log strength gives log', () => {
    const warnHarness = make([rule('w', { tool: 'Bash' }, 'deny', 'warn')]);
    const warned = evaluateToolCall(warnHarness, bash('ls'), {});
    expect(warned.decision).toBe('warn');
    expect(warned.ruleId).toBe('w');
    expect(warned.reason).toBe('why w');
    const logHarness = make([rule('l', { tool: 'Bash' }, 'ask', 'log')]);
    expect(evaluateToolCall(logHarness, bash('ls'), {}).decision).toBe('log');
  });

  /** Checks that warn (priority 4) beats log (priority 5) and that the first of equal priority wins. */
  it('the first rule of the highest priority gives the rule id', () => {
    const harness = make([
      rule('l1', { tool: 'Bash' }, 'deny', 'log'),
      rule('w1', { tool: 'Bash' }, 'deny', 'warn'),
      rule('w2', { tool: 'Bash' }, 'ask', 'warn'),
    ]);
    expect(evaluateToolCall(harness, bash('ls'), {}).ruleId).toBe('w1');
  });
});

describe('evaluateToolCall conditions', () => {
  /** Checks that a rule with an empty condition never fires and is listed as skipped. */
  it('a rule with an empty if is skipped with rule has no condition', () => {
    const harness = make([rule('blank', {})]);
    const result = evaluateToolCall(harness, bash('ls'), {});
    expect(result.decision).toBe('none');
    expect(result.skipped).toEqual([{ ruleId: 'blank', why: 'rule has no condition' }]);
  });

  /** Checks that a rule for another moment is ignored and not listed. */
  it('a rule that is not before-tool is ignored', () => {
    const harness = make([
      { id: 'later', when: 'stop', if: {}, then: 'require', reason: 'r', strength: 'warn' },
    ]);
    const result = evaluateToolCall(harness, bash('ls'), {});
    expect(result).toEqual({ decision: 'none', skipped: [] });
  });

  /** Checks that a tool glob matches MCP tool names, and a plain name matches only itself. */
  it('a tool glob matches mcp tools', () => {
    const harness = make([rule('gh', { tool: 'mcp__github__*' })]);
    expect(evaluateToolCall(harness, { tool: 'mcp__github__create_issue', input: {} }, {}).decision).toBe('deny');
    expect(evaluateToolCall(harness, { tool: 'mcp__gitlab__create_issue', input: {} }, {}).decision).toBe('none');
  });

  /** Checks that an absolute path inside the workspace is made relative before the glob runs. */
  it('an absolute path inside the workspace is made relative first', () => {
    const harness = make([rule('src', { path: 'src/**' })]);
    const ctx = { workspaceRoot: '/w' };
    const inside = { tool: 'Read', input: { file_path: '/w/src/a.ts' } };
    const outside = { tool: 'Read', input: { file_path: '/other/src/a.ts' } };
    expect(evaluateToolCall(harness, inside, ctx).decision).toBe('deny');
    expect(evaluateToolCall(harness, outside, ctx).decision).toBe('none');
  });

  /** Checks that a dotfile such as `.env` matches a `**` glob. */
  it('a dotfile path matches', () => {
    const harness = make([rule('env', { path: '**/.env' })]);
    const call = { tool: 'Read', input: { file_path: '/w/.env' } };
    expect(evaluateToolCall(harness, call, { workspaceRoot: '/w' }).decision).toBe('deny');
  });

  /** Checks that the path comes from file_path, then path, then notebook_path. */
  it('the path falls back from file_path to path to notebook_path', () => {
    const harness = make([rule('src', { path: 'src/**' })]);
    for (const key of ['file_path', 'path', 'notebook_path']) {
      const result = evaluateToolCall(harness, { tool: 'Read', input: { [key]: 'src/a.ts' } }, {});
      expect(result.decision).toBe('deny');
    }
    expect(evaluateToolCall(harness, { tool: 'Read', input: {} }, {}).decision).toBe('none');
  });

  /** Checks that role matches only the listed roles and that phase matches the listed phases. */
  it('role and phase conditions match the named values', () => {
    const harness = make(
      [rule('by-role', { role: ['scout'] }), rule('by-phase', { phase: ['plan', 'build'] })],
      { roles: { scout: {} }, phases: ['plan', 'build'] },
    );
    expect(evaluateToolCall(harness, bash('ls'), { role: 'scout', phase: 'plan' }).ruleId).toBe('by-role');
    expect(evaluateToolCall(harness, bash('ls'), { role: 'other', phase: 'build' }).ruleId).toBe('by-phase');
    expect(evaluateToolCall(harness, bash('ls'), { role: 'other', phase: 'x' }).decision).toBe('none');
  });

  /** Checks that a rule keyed on a role the context lacks is skipped only when its other keys match. */
  it('a skipped rule needs all its known keys to match first', () => {
    const harness = make([rule('r', { tool: 'Bash', role: ['scout'] })], { roles: { scout: {} } });
    expect(evaluateToolCall(harness, { tool: 'Edit', input: {} }, {}).skipped).toEqual([]);
    expect(evaluateToolCall(harness, bash('ls'), {}).skipped).toEqual([{ ruleId: 'r', why: 'role not known' }]);
  });
});
