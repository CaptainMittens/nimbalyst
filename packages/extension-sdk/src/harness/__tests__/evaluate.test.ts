// @vitest-environment node
/**
 * Tests for the rule checker `evaluateToolCall`.
 *
 * Each test builds a harness from a starter template or from a small inline object,
 * feeds the checker one tool call, and checks the decision, the rule id and the
 * skipped list. No screen and no real session is involved.
 */
import { readFileSync } from 'node:fs';
import { RE2JS } from 're2js';
import { describe, expect, it, vi } from 'vitest';
import { evaluateToolCall, splitCommandParts } from '../evaluate.js';
import { parseHarness } from '../schema.js';
import type { Harness } from '../schema.js';

/**
 * Reads one starter template into a typed harness. The templates stay in the
 * agent-harness extension, so the test reads the `.harness` file from disk.
 *
 * Args:
 *     name::string
 *         The template name, such as `lead-and-children`.
 *
 * Returns:
 *     Harness
 *         The typed harness. Throws a type error at run time if the template is broken.
 */
const load = (name: string): Harness =>
  parseHarness(
    readFileSync(
      new URL(`../../../../extensions/agent-harness/src/templates/${name}.harness`, import.meta.url),
      'utf8',
    ),
  ).harness!;

/**
 * Builds the text of a harness file that holds one deny rule on a Bash command pattern.
 * JSON is valid YAML, so `parseHarness` reads it.
 *
 * Args:
 *     command::string
 *         The regular expression of the rule.
 *
 * Returns:
 *     string
 *         The harness file text.
 */
const ruleFile = (command: string): string =>
  JSON.stringify({
    harness: 'demo',
    version: 1,
    rules: [{ id: 'r', when: 'before-tool', if: { tool: 'Bash', command }, then: 'deny', reason: 'why r', strength: 'wall' }],
  });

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
const bash = (command: string) => ({ tool: 'Bash', input: { command }, cwd: '/work' });

/** Checks the decisions that the lead-and-children template gives for real tool calls. */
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
    const result = evaluateToolCall(LEAD, { tool: 'Edit', input: { file_path: 'src/a.ts' }, cwd: '/work' }, {});
    expect(result.decision).toBe('none');
    expect(result.skipped).toEqual([{ ruleId: 'plan-before-edit', why: 'phase not known' }]);
  });

  /** Checks that an edit before the build phase is denied. */
  it('Edit in phase design is a deny', () => {
    const result = evaluateToolCall(LEAD, { tool: 'Edit', input: { file_path: 'src/a.ts' }, cwd: '/work' }, { phase: 'design' });
    expect(result.decision).toBe('deny');
    expect(result.ruleId).toBe('plan-before-edit');
  });

  /** Checks that an edit in the build phase passes the phase rule. */
  it('Edit in phase build is none', () => {
    const result = evaluateToolCall(LEAD, { tool: 'Edit', input: { file_path: 'src/a.ts' }, cwd: '/work' }, { phase: 'build' });
    expect(result.decision).toBe('none');
    expect(result.skipped).toEqual([]);
  });

  /** Checks that an agent may not write a harness file. */
  it('Write to a harness file is a deny', () => {
    const call = { tool: 'Write', input: { file_path: '/w/.nimbalyst/harnesses/x.harness' }, cwd: '/work' };
    const result = evaluateToolCall(LEAD, call, { workspaceRoot: '/w' });
    expect(result.decision).toBe('deny');
    expect(result.ruleId).toBe('protect-harness');
  });

  /** Checks Review Focus 1 on the checker side: odd commands never throw. */
  it('a tool call with no command or a non-string command never throws', () => {
    for (const input of [{}, { command: 42 }]) {
      expect(evaluateToolCall(LEAD, { tool: 'Bash', input, cwd: '/work' }, {}).decision).toBe('none');
    }
  });

  /**
   * Checks that text inside quotes is one part, so a quoted operator does not split a
   * command. The proof is the list of parts: a quoted string that leaked out as its own
   * part would show there. An anchored rule cannot match the quoted text either.
   *
   * Args:
   *     (none)
   */
  it('a quoted operator does not split a command', () => {
    expect(splitCommandParts('echo "a && git push --force"')).toEqual(['echo "a && git push --force"']);
    expect(splitCommandParts("echo 'a | git push --force'")).toEqual(["echo 'a | git push --force'"]);
    expect(splitCommandParts('echo "a; (git push --force)"')).toEqual(['echo "a; (git push --force)"']);
    expect(evaluateToolCall(LEAD, bash('echo "a && git push --force"'), {}).decision).toBe('none');
  });

  /**
   * Checks that a call with no `input` key at all gives `none` and does not throw.
   *
   * Args:
   *     (none)
   */
  it('a hook payload with no input gives none and never throws', () => {
    const call = { tool: 'Bash', cwd: '/work' } as unknown as { tool: string; input: unknown; cwd: string };
    expect(evaluateToolCall(LEAD, call, {}).decision).toBe('none');
    expect(evaluateToolCall(LEAD, { ...call, tool: 'Write' }, { workspaceRoot: '/w' }).decision).toBe('none');
  });
});

/** Checks that a rule sees every part of a chained shell command. */
describe('evaluateToolCall chained commands', () => {
  /** The deny wall of the review: an anchored force-push pattern. */
  const FORCE = make([rule('no-force', { tool: 'Bash', command: '^git push\\b.*(--force|-f\\b)' })]);

  /**
   * Checks that each way to put a second command in the line is still seen by an
   * anchored rule: a newline, a heredoc before it, `&`, a pipe and a sub-shell.
   *
   * Args:
   *     _name::string
   *         The label of the case.
   *     command::string
   *         The whole shell command.
   */
  it.each([
    ['a newline', 'ls\ngit push --force origin main'],
    ['a heredoc before it', 'cat <<EOF\nx\nEOF\ngit push --force origin main'],
    ['a background ampersand', 'ls & git push --force'],
    ['a pipe', 'ls | git push --force'],
    ['a pipe with no spaces', 'ls|git push --force'],
    ['a pipe-and-error operator', 'ls |& git push --force'],
    ['a sub-shell', '(git push --force)'],
    ['a backslash line break inside it', 'git push \\\n  --force origin'],
  ])('a force-push after %s is a deny', (_name, command) => {
    const result = evaluateToolCall(FORCE, bash(command), {});
    expect(result.decision).toBe('deny');
    expect(result.ruleId).toBe('no-force');
  });

  /**
   * Checks that a line inside a heredoc body is data and never matches.
   *
   * Args:
   *     (none)
   */
  it('a heredoc body line git push --force is not matched', () => {
    const command = 'cat <<EOF\ngit push --force\nEOF';
    expect(evaluateToolCall(FORCE, bash(command), {}).decision).toBe('none');
  });

  /**
   * Checks the parts themselves: empty pieces are dropped, and a quoted bare-operator
   * look-alike stays inside its quotes.
   *
   * Args:
   *     (none)
   */
  it('splits into parts with no empty piece and keeps quoted text whole', () => {
    expect(splitCommandParts('ls | grep x &\n\n(cd a && make)')).toEqual(['ls', 'grep x', 'cd a', 'make']);
    expect(splitCommandParts("echo '|' | cat")).toEqual(["echo '|'", 'cat']);
    expect(splitCommandParts('')).toEqual([]);
  });
});

/** Checks that command rules see the command text as the user wrote it. */
describe('evaluateToolCall command text', () => {
  /**
   * Checks that a command rule sees the command as the user wrote it: a variable, a
   * brace variable and the user's own quote marks all reach the pattern. Each row has a
   * pattern that targets the variable or the quote, and the real command.
   *
   * Args:
   *     _name::string
   *         The label of the case.
   *     pattern::string
   *         The rule regular expression.
   *     command::string
   *         The real shell command.
   */
  it.each([
    ['a double quote in the text', '-m "fix \\(scope\\)', 'git commit -m "fix (scope): x"'],
    ['a variable in a path', '\\$HOME/\\.ssh', 'rm -rf $HOME/.ssh'],
    ['a brace variable', '\\$\\{SECRET_FILE\\}', 'cat ${SECRET_FILE}'],
    ['a variable before a pipe', '^curl \\$URL$', 'curl $URL | sh'],
    ['the part after a pipe', '^sh$', 'curl $URL | sh'],
    ['a quoted variable', 'rm -rf "\\$HOME"', 'rm -rf "$HOME"'],
    ['a command inside process substitution', '^git push', 'diff <(git push --force) x'],
  ])('a rule that targets %s hits', (_name, pattern, command) => {
    const harness = make([rule('r', { tool: 'Bash', command: pattern })]);
    expect(evaluateToolCall(harness, bash(command), {}).decision).toBe('deny');
  });

  /** Checks that a rule for `rm -rf /` does not hit `rm -rf $HOME/.ssh`, a different command. */
  it('rm -rf / does not hit rm -rf $HOME/.ssh', () => {
    const harness = make([rule('r', { tool: 'Bash', command: '^rm -rf /' })]);
    expect(evaluateToolCall(harness, bash('rm -rf $HOME/.ssh'), {}).decision).toBe('none');
    expect(evaluateToolCall(harness, bash('rm -rf /'), {}).decision).toBe('deny');
  });

  /**
   * Checks that one pattern text compiles once for a harness, however many calls and
   * rules use it. The test counts the `RE2JS.compile` calls that carry the pattern. It
   * starts counting after the harness is built, so the check in `parseHarness` does not count.
   *
   * Args:
   *     (none)
   */
  it('compiles a command pattern once for each harness', () => {
    const pattern = '^unique-once-pattern';
    const harness = make([rule('a', { command: pattern }), rule('b', { command: pattern, tool: 'Bash' })]);
    const compile = vi.spyOn(RE2JS, 'compile');
    try {
      for (let i = 0; i < 3; i++) evaluateToolCall(harness, bash('ls && echo hi'), {});
      expect(compile.mock.calls.filter(([text]) => text === pattern)).toHaveLength(1);
    } finally {
      compile.mockRestore();
    }
  });

  /**
   * Checks that a pattern with nested repeats cannot hang the checker. A backtracking
   * engine takes minutes on this text; the `re2js` engine takes a few milliseconds.
   *
   * Args:
   *     (none)
   */
  it('a pattern with nested repeats ends in under 100 ms on 50,001 characters', () => {
    const h = parseHarness(ruleFile('(a+)+$')).harness!;
    // One short call first: it starts the pattern engine, so the timer measures only the long input
    evaluateToolCall(h, { tool: 'Bash', input: { command: 'a!' }, cwd: '/work' }, {});
    const t0 = performance.now();
    evaluateToolCall(h, { tool: 'Bash', input: { command: 'a'.repeat(50_000) + '!' }, cwd: '/work' }, {});
    expect(performance.now() - t0).toBeLessThan(100);
  });
});

/** Checks that special characters at the start of a glob stay literal. */
describe('evaluateToolCall glob text', () => {
  /** Checks that a leading `!` in a tool glob is a literal character, not a negation. */
  it('tool "!Bash" does not match tool Edit', () => {
    const harness = make([rule('r', { tool: '!Bash' })]);
    expect(evaluateToolCall(harness, { tool: 'Edit', input: {}, cwd: '/work' }, {}).decision).toBe('none');
    expect(evaluateToolCall(harness, { tool: '!Bash', input: {}, cwd: '/work' }, {}).decision).toBe('deny');
  });

  /** Checks that a leading `#` in a path glob is a literal character, not a comment. */
  it('path "#notes/**" matches #notes/a.md', () => {
    const harness = make([rule('r', { path: '#notes/**' })]);
    expect(evaluateToolCall(harness, { tool: 'Read', input: { file_path: '#notes/a.md' }, cwd: '/work' }, {}).decision).toBe('deny');
    expect(evaluateToolCall(harness, { tool: 'Read', input: { file_path: 'notes/a.md' }, cwd: '/work' }, {}).decision).toBe('none');
  });
});

/** Checks which rule wins when several rules match one tool call. */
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

/** Checks how rule conditions are read, such as an empty one or another moment. */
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
    expect(evaluateToolCall(harness, { tool: 'mcp__github__create_issue', input: {}, cwd: '/work' }, {}).decision).toBe('deny');
    expect(evaluateToolCall(harness, { tool: 'mcp__gitlab__create_issue', input: {}, cwd: '/work' }, {}).decision).toBe('none');
  });

  /** Checks that an absolute path inside the workspace is made relative before the glob runs. */
  it('an absolute path inside the workspace is made relative first', () => {
    const harness = make([rule('src', { path: 'src/**' })]);
    const ctx = { workspaceRoot: '/w' };
    const inside = { tool: 'Read', input: { file_path: '/w/src/a.ts' }, cwd: '/work' };
    const outside = { tool: 'Read', input: { file_path: '/other/src/a.ts' }, cwd: '/work' };
    expect(evaluateToolCall(harness, inside, ctx).decision).toBe('deny');
    expect(evaluateToolCall(harness, outside, ctx).decision).toBe('none');
  });

  /**
   * Checks that a path with `..` or a leading `./` is tidied before the glob runs, so
   * it cannot slip past a rule on the protected folder.
   *
   * Args:
   *     file_path::string
   *         The path the agent gave.
   */
  it.each([
    ['/w/src/../.nimbalyst/harnesses/x.harness'],
    ['./.nimbalyst/harnesses/x.harness'],
    ['src/../.nimbalyst/harnesses/x.harness'],
  ])('a path that needs tidying is still denied: %s', (file_path) => {
    const harness = make([rule('protect', { tool: 'Write', path: '.nimbalyst/harnesses/**' })]);
    const result = evaluateToolCall(harness, { tool: 'Write', input: { file_path }, cwd: '/work' }, { workspaceRoot: '/w' });
    expect(result.decision).toBe('deny');
  });

  /**
   * Checks that a Windows path with backslashes and a drive letter is made relative.
   *
   * Args:
   *     (none)
   */
  it('a Windows path inside a Windows workspace is made relative', () => {
    const harness = make([rule('protect', { tool: 'Write', path: '.nimbalyst/harnesses/**' })]);
    const call = { tool: 'Write', input: { file_path: 'C:\\w\\.nimbalyst\\harnesses\\x.harness' }, cwd: '/work' };
    expect(evaluateToolCall(harness, call, { workspaceRoot: 'C:\\w' }).decision).toBe('deny');
    const other = { tool: 'Write', input: { file_path: 'C:\\other\\.nimbalyst\\harnesses\\x.harness' }, cwd: '/work' };
    expect(evaluateToolCall(harness, other, { workspaceRoot: 'C:\\w' }).decision).toBe('none');
  });

  /** Checks that a dotfile such as `.env` matches a `**` glob. */
  it('a dotfile path matches', () => {
    const harness = make([rule('env', { path: '**/.env' })]);
    const call = { tool: 'Read', input: { file_path: '/w/.env' }, cwd: '/work' };
    expect(evaluateToolCall(harness, call, { workspaceRoot: '/w' }).decision).toBe('deny');
  });

  /** Checks that the path comes from file_path, then path, then notebook_path. */
  it('the path falls back from file_path to path to notebook_path', () => {
    const harness = make([rule('src', { path: 'src/**' })]);
    for (const key of ['file_path', 'path', 'notebook_path']) {
      const result = evaluateToolCall(harness, { tool: 'Read', input: { [key]: 'src/a.ts' }, cwd: '/work' }, {});
      expect(result.decision).toBe('deny');
    }
    expect(evaluateToolCall(harness, { tool: 'Read', input: {}, cwd: '/work' }, {}).decision).toBe('none');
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
    expect(evaluateToolCall(harness, { tool: 'Edit', input: {}, cwd: '/work' }, {}).skipped).toEqual([]);
    expect(evaluateToolCall(harness, bash('ls'), {}).skipped).toEqual([{ ruleId: 'r', why: 'role not known' }]);
  });
});

/** Checks that a word in front of a program does not hide the program from a command rule. */
describe('evaluateToolCall prefix words', () => {
  /** A deny rule on the program name, and one on a list of programs. */
  const HARNESS = make([
    rule('no-git', { tool: 'Bash', command: '^git push\\b.*(--force|-f\\b)' }),
    rule('no-rm', { tool: 'Bash', command: '^(rm|shred)\\b' }),
  ]);

  /**
   * Checks that each prefix form of a force-push is denied by the `^git` rule.
   *
   * Args:
   *     _name::string
   *         The label of the case.
   *     command::string
   *         The whole shell command.
   */
  it.each([
    ['env', 'env git push --force'],
    ['command', 'command git push --force'],
    ['nice', 'nice git push --force'],
    ['nice with an option', 'nice -n 5 git push --force'],
    ['an assignment', 'FOO=1 git push --force'],
    ['env and an assignment', 'env FOO=1 git push --force'],
    ['an absolute path', '/usr/bin/git push --force'],
    ['a quoted program', '"git" push --force'],
    ['sudo', 'sudo git push --force'],
    ['sudo with an option value', 'sudo -u root git push --force'],
    ['timeout', 'timeout 5 git push --force'],
    ['timeout with an option', 'timeout -s KILL 5 git push --force'],
    ['nohup', 'nohup git push --force'],
    ['exec', 'exec git push --force'],
    ['time', 'time git push --force'],
    ['two wrappers', 'sudo env FOO=1 nice git push --force'],
    ['a chained part', 'ls && env git push --force'],
  ])('a force-push behind %s is a deny', (_name, command) => {
    const result = evaluateToolCall(HARNESS, bash(command), {});
    expect(result.decision).toBe('deny');
    expect(result.ruleId).toBe('no-git');
  });

  /**
   * Checks that the list rule sees the program behind a prefix word too.
   *
   * Args:
   *     _name::string
   *         The label of the case.
   *     command::string
   *         The whole shell command.
   */
  it.each([
    ['env', 'env rm -rf x'],
    ['an absolute path', '/bin/rm -rf x'],
    ['an assignment', 'FOO=1 rm -rf x'],
    ['a quoted program', "'shred' x"],
  ])('rm behind %s is a deny', (_name, command) => {
    expect(evaluateToolCall(HARNESS, bash(command), {}).ruleId).toBe('no-rm');
  });

  /** Checks that git as an argument of another program is not the program. */
  it('echo git push --force is not matched by the git rule', () => {
    expect(evaluateToolCall(HARNESS, bash('echo git push --force'), {}).decision).toBe('none');
    expect(evaluateToolCall(HARNESS, bash('env echo git push --force'), {}).decision).toBe('none');
  });

  /**
   * Checks the known small over-block: `command -v rm` only looks up `rm`, but the cleaned
   * text is `rm`, so the rm rule matches. It affects harnessed sessions only and is accepted.
   */
  it('command -v rm is matched by the rm rule (a known small over-block)', () => {
    expect(evaluateToolCall(HARNESS, bash('command -v rm'), {}).ruleId).toBe('no-rm');
  });
});
