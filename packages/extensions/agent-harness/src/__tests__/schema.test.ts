// @vitest-environment node
/**
 * Tests for the .harness schema: reading, checking, saving and editing a file.
 *
 * Each test feeds plain text to `parseHarness` or an edit helper and checks the
 * errors, warnings, line numbers and the saved text. No screen is involved.
 */
import { describe, expect, it } from 'vitest';
import {
  addRule,
  deleteRule,
  parseHarness,
  RuleSchema,
  serializeHarness,
  setRule,
} from '../schema';

/** A 6-line harness (one comment line) used for the round trip and the edits. */
const SIX = ['# note', 'harness: demo', 'version: 1', 'phases:', '  - plan', '  - build', ''].join('\n');

/** A harness with an unknown top-level key `colour` on line 3. */
const COLOUR = ['harness: demo', 'version: 1', 'colour: red', ''].join('\n');

/** A harness with an unknown key `colour` inside the first rule, on line 10. */
const NESTED = [
  'harness: demo', 'version: 1', 'rules:', '  - id: r1', '    when: before-tool',
  '    if: { tool: Bash }', '    then: deny', '    reason: no', '    strength: wall',
  '    colour: red', '',
].join('\n');

/** A valid rule that the edit tests add to a file. */
const RULE = {
  id: 'new-rule', when: 'before-tool', if: { tool: 'Bash' }, then: 'deny', reason: 'no', strength: 'wall',
} as const;

/** One rule as text, with a comment line on top, for the delete and replace tests. */
const ONE_RULE = [
  '# keep me', 'harness: demo', 'version: 1', 'rules:', '  - id: r1', '    when: before-tool',
  '    if: { tool: Bash }', '    then: deny', '    reason: no', '    strength: wall', '',
].join('\n');

/** One rule with a comment above `reason`, a `note` key and a `colour` key inside `if` that no form knows. */
const RICH_RULE = [
  '# keep me', 'harness: demo', 'version: 1', 'rules:', '  - id: r1', '    when: before-tool',
  '    if:', '      # the tool', '      tool: Bash', '      command: rm', '      colour: red',
  '    then: deny', '    # why this rule exists', '    reason: no', '    strength: wall',
  '    locked: true', '    note: keep this', '',
].join('\n');

/**
 * Builds a harness text that holds one rule line block after a small header.
 *
 * Args:
 *     lines::string[]
 *         The lines of one rule, written as a YAML list item.
 *
 * Returns:
 *     string
 *         The full harness text.
 */
function withRules(...lines: string[][]): string {
  return ['harness: demo', 'version: 1', 'rules:', ...lines.flat(), ''].join('\n');
}

/** Checks reading harness text and writing it back out. */
describe('parseHarness and serializeHarness', () => {
  /** Checks that parse then save gives back the same text, comment included. */
  it('a 6-line harness with a comment round-trips to identical text', () => {
    expect(serializeHarness(parseHarness(SIX).doc)).toBe(SIX);
  });

  /** Checks that an unknown top-level key is a warning on its own line. */
  it('an unknown top-level key gives 1 warning on its line and keeps the file', () => {
    const result = parseHarness(COLOUR);
    expect(result.errors.length).toBe(0);
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0].line).toBe(3);
    expect(result.warnings[0].path).toEqual(['colour']);
    expect(result.harness).not.toBeNull();
  });

  /** Checks that broken YAML gives one error with a line and no schema checks. */
  it('a YAML error gives exactly 1 error with a line and skips zod', () => {
    const result = parseHarness('phases: [a');
    expect(result.errors.length).toBe(1);
    expect(typeof result.errors[0].line).toBe('number');
    expect(result.harness).toBeNull();
    expect(result.warnings.length).toBe(0);
  });

  /** Checks that an empty file and a comment-only file are not errors. */
  it('empty text and comment-only text give harness null with no issues', () => {
    for (const text of ['', '# only a comment\n']) {
      const result = parseHarness(text);
      expect(result.harness).toBeNull();
      expect(result.errors).toEqual([]);
      expect(result.warnings).toEqual([]);
    }
  });

  /** Checks that an unknown key inside a rule warns on the line of that key. */
  it('an unknown key inside a rule warns on its own line', () => {
    const result = parseHarness(NESTED);
    expect(result.errors.length).toBe(0);
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0].path).toEqual(['rules', 0, 'colour']);
    expect(result.warnings[0].line).toBe(10);
  });

  /** Checks that a clean file gives the typed value and no issues. */
  it('a valid file gives the typed harness and no issues', () => {
    const result = parseHarness(withRules(['  - id: r1', '    when: before-tool', '    if: { tool: Bash }',
      '    then: deny', '    reason: no', '    strength: wall']));
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.harness?.rules?.[0].id).toBe('r1');
  });
});

/** Checks the mistakes that make a harness file invalid. */
describe('parseHarness checks', () => {
  /** Checks that a gate may only name phases the file lists. */
  it('a gate to an unknown phase gives 1 error', () => {
    const text = ['harness: demo', 'version: 1', 'phases: [plan]',
      'gates: [{ from: plan, to: ship, needs: x }]', ''].join('\n');
    const result = parseHarness(text);
    expect(result.errors.length).toBe(1);
    expect(result.errors[0].path).toEqual(['gates', 0, 'to']);
    expect(result.harness).toBeNull();
  });

  /** Checks that an allow rule has to be a wall. */
  it('then allow with strength log gives 1 error', () => {
    const result = parseHarness(withRules(['  - id: r1', '    when: before-tool', '    if: { tool: Bash }',
      '    then: allow', '    reason: ok', '    strength: log']));
    expect(result.errors.length).toBe(1);
  });

  /** Checks that two rules cannot share one id. */
  it('two rules with one id give 1 error', () => {
    const rule = ['    when: before-tool', '    if: { tool: Bash }', '    then: deny', '    reason: no',
      '    strength: wall'];
    const result = parseHarness(withRules(['  - id: r1', ...rule], ['  - id: r1', ...rule]));
    expect(result.errors.length).toBe(1);
    expect(result.errors[0].path).toEqual(['rules', 1, 'id']);
  });

  /** Checks that an empty If on a before-tool rule is a warning, not an error. */
  it('a before-tool rule with an empty if gives 1 warning', () => {
    const result = parseHarness(withRules(['  - id: r1', '    when: before-tool', '    if: {}',
      '    then: deny', '    reason: no', '    strength: wall']));
    expect(result.errors.length).toBe(0);
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0].path).toEqual(['rules', 0, 'if']);
  });

  /** Checks that `extends` is kept and warned about. */
  it('extends gives 1 warning', () => {
    const result = parseHarness(['harness: demo', 'version: 1', 'extends: base', ''].join('\n'));
    expect(result.errors.length).toBe(0);
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0].path).toEqual(['extends']);
    expect(result.warnings[0].message).toBe('extends is not supported yet');
    expect(result.harness).not.toBeNull();
  });

  /** Checks that inject is only allowed for rules that are not before-tool. */
  it('then inject on a before-tool rule gives 1 error', () => {
    const result = parseHarness(withRules(['  - id: r1', '    when: before-tool', '    if: { tool: Bash }',
      '    then: inject', '    reason: no', '    strength: warn']));
    expect(result.errors.length).toBe(1);
  });

  /** Checks that inject is fine on a rule for another moment such as a stop. */
  it('then inject on a stop rule gives no error', () => {
    const result = parseHarness(withRules(['  - id: r1', '    when: stop', '    if: {}',
      '    then: inject', '    reason: tell', '    strength: warn']));
    expect(result.errors).toEqual([]);
  });

  /** Checks that a command that is not a valid regular expression is an error. */
  it('an invalid command regex gives 1 error', () => {
    const result = parseHarness(withRules(['  - id: r1', '    when: before-tool',
      '    if: { tool: Bash, command: "(" }', '    then: deny', '    reason: no', '    strength: wall']));
    expect(result.errors.length).toBe(1);
    expect(result.errors[0].path).toEqual(['rules', 0, 'if', 'command']);
  });

  /** Checks that role_not may only name roles the file defines. */
  it('role_not naming a role that does not exist gives 1 error', () => {
    const text = ['harness: demo', 'version: 1', 'roles:', '  lead: {}', 'rules:', '  - id: r1',
      '    when: before-tool', '    if: { role_not: [ghost] }', '    then: deny', '    reason: no',
      '    strength: wall', ''].join('\n');
    const result = parseHarness(text);
    expect(result.errors.length).toBe(1);
    expect(result.errors[0].path).toEqual(['rules', 0, 'if', 'role_not', 0]);
  });

  /** Checks that phase and phase_before may only name listed phases. */
  it('phase_before naming a phase that does not exist gives 1 error', () => {
    const text = ['harness: demo', 'version: 1', 'phases: [plan]', 'rules:', '  - id: r1',
      '    when: before-tool', '    if: { phase_before: ship }', '    then: deny', '    reason: no',
      '    strength: wall', ''].join('\n');
    expect(parseHarness(text).errors.length).toBe(1);
  });

  /** Checks that a rule keeps its semantic errors when it also has an unknown key. */
  it('an unknown key does not hide a real error in the same file', () => {
    const result = parseHarness(withRules(['  - id: r1', '    when: before-tool', '    if: { tool: Bash }',
      '    then: allow', '    reason: ok', '    strength: log', '    colour: red']));
    expect(result.warnings.length).toBe(1);
    expect(result.errors.length).toBe(1);
  });

  /** Checks that a missing required key is an error on the nearest parent line. */
  it('a missing required key gives 1 error on the line of its parent', () => {
    const result = parseHarness(['harness: demo', ''].join('\n'));
    expect(result.errors.length).toBe(1);
    expect(result.errors[0].path).toEqual(['version']);
    expect(result.errors[0].line).toBe(1);
  });

  /** Checks that a YAML alias with no anchor gives an error and does not throw (review finding I2). */
  it('harness: *x gives exactly 1 error with line null and does not throw', () => {
    const result = parseHarness('harness: *x\n');
    expect(result.errors.length).toBe(1);
    expect(result.errors[0].message).toContain('Unresolved alias');
    expect(result.errors[0].line).toBeNull();
    expect(result.harness).toBeNull();
  });

  /** Checks the same for an alias in the middle of the file. */
  it('roles: *shared gives exactly 1 error and does not throw', () => {
    const result = parseHarness(['harness: demo', 'version: 1', 'roles: *shared', ''].join('\n'));
    expect(result.errors.length).toBe(1);
    expect(result.harness).toBeNull();
  });
});

/** Checks that one rule can be checked alone. */
describe('RuleSchema', () => {
  /** Checks that one rule can be checked alone, with the rule-level checks. */
  it('accepts a valid rule and rejects allow with strength log', () => {
    expect(RuleSchema.safeParse(RULE).success).toBe(true);
    expect(RuleSchema.safeParse({ ...RULE, then: 'allow', strength: 'log' }).success).toBe(false);
  });
});

/** Checks the helpers that edit a harness document and keep its comments. */
describe('edit helpers', () => {
  /** Checks that adding a rule keeps the comment line. */
  it('addRule keeps the comment line', () => {
    expect(serializeHarness(addRule(parseHarness(SIX).doc, RULE))).toContain('# note');
  });

  /** Checks adding the first rule to a file with no rules key (Review Focus 2). */
  it('addRule on a file with no rules key adds a rules list at the end and never changes its input', () => {
    const { doc } = parseHarness(SIX);
    const before = serializeHarness(doc);
    const next = addRule(doc, RULE);
    expect(serializeHarness(doc)).toBe(before);
    const text = serializeHarness(next);
    const reparsed = parseHarness(text);
    expect(reparsed.errors.length).toBe(0);
    expect(reparsed.harness?.rules?.length).toBe(1);
    expect(text.trimEnd().endsWith('strength: wall')).toBe(true);
    expect(text).toContain('# note');
  });

  /** Checks that a new rule goes after the rules the file already has. */
  it('addRule on a file with rules appends after the last rule', () => {
    const next = addRule(parseHarness(ONE_RULE).doc, RULE);
    const ids = parseHarness(serializeHarness(next)).harness?.rules?.map((r) => r.id);
    expect(ids).toEqual(['r1', 'new-rule']);
  });

  /** Checks deleting the only rule (Review Focus 2). */
  it('deleteRule of the only rule leaves a file that still parses', () => {
    const { doc } = parseHarness(ONE_RULE);
    const text = serializeHarness(deleteRule(doc, 'r1'));
    const reparsed = parseHarness(text);
    expect(reparsed.errors.length).toBe(0);
    expect(reparsed.harness?.rules).toEqual([]);
    expect(text).toContain('# keep me');
    expect(serializeHarness(doc)).toBe(ONE_RULE);
  });

  /** Checks that a rule can be added again after the list was emptied. */
  it('addRule after deleteRule of the only rule gives a file with 1 rule', () => {
    const emptied = deleteRule(parseHarness(ONE_RULE).doc, 'r1');
    const reparsed = parseHarness(serializeHarness(addRule(emptied, RULE)));
    expect(reparsed.errors.length).toBe(0);
    expect(reparsed.harness?.rules?.map((r) => r.id)).toEqual(['new-rule']);
  });

  /** Checks that a replaced rule keeps its place in the list. */
  it('setRule replaces the rule with that id and keeps its position', () => {
    const two = addRule(parseHarness(ONE_RULE).doc, RULE);
    const next = setRule(two, 'r1', { ...RULE, id: 'r1', reason: 'changed' });
    const rules = parseHarness(serializeHarness(next)).harness?.rules;
    expect(rules?.map((r) => r.id)).toEqual(['r1', 'new-rule']);
    expect(rules?.[0].reason).toBe('changed');
    expect(serializeHarness(two)).not.toContain('changed');
  });

  /** Checks that an edit keeps the comment inside the rule and the key that the form does not know. */
  it('setRule keeps a comment inside the rule and an unknown key, and shows the new reason', () => {
    const { doc } = parseHarness(RICH_RULE);
    const text = serializeHarness(setRule(doc, 'r1', { ...RULE, id: 'r1', reason: 'changed', locked: true }));
    expect(text).toContain('# why this rule exists');
    expect(text).toContain('note: keep this');
    expect(text).toContain('reason: changed');
    expect(text).not.toContain('reason: no');
    expect(text).toContain('# keep me');
    expect(serializeHarness(doc)).toBe(RICH_RULE);
  });

  /** Checks that a key the new rule leaves out is removed when the Rule type knows it. */
  it('setRule removes a known field that the new rule leaves out', () => {
    const { doc } = parseHarness(RICH_RULE);
    const text = serializeHarness(setRule(doc, 'r1', { ...RULE, id: 'r1' }));
    expect(text).not.toContain('locked');
    expect(text).toContain('note: keep this');
  });

  /** Checks that a condition key the form does not know stays, and a known one that the form empties goes. */
  it('setRule keeps an unknown key inside if and drops a known condition key that the form left out', () => {
    const { doc } = parseHarness(RICH_RULE);
    const text = serializeHarness(setRule(doc, 'r1', { ...RULE, id: 'r1', if: { tool: 'Edit' } }));
    expect(text).toContain('colour: red');
    expect(text).toContain('tool: Edit');
    expect(text).not.toContain('command:');
    expect(text).toContain('# the tool');
  });

  /** A rule whose `if.path` list holds a comment on the key and a comment on its first item (review finding M5). */
  const PATH_LIST = [
    'harness: demo', 'version: 1', 'rules:', '  - id: r1', '    when: before-tool', '    if:',
    '      tool: Edit', '      path:   # which files', '        - a/**   # first glob', '        - b/**',
    '    then: deny', '    reason: no', '    strength: wall', '',
  ].join('\n');

  /** Checks that changing one list item keeps the comment on the key and on the items that stay. */
  it('setRule keeps the comments of a list when one item changes', () => {
    const { doc } = parseHarness(PATH_LIST);
    const text = serializeHarness(
      setRule(doc, 'r1', { ...RULE, id: 'r1', if: { tool: 'Edit', path: ['a/**', 'c/**'] } }),
    );
    expect(text).toContain('# which files');
    expect(text).toContain('# first glob');
    expect(text).toContain('c/**');
    expect(text).not.toContain('b/**');
    expect(parseHarness(text).errors).toEqual([]);
  });

  /** Checks that a comment at the end of an unchanged list line stays when a later item is added or removed. */
  it('setRule keeps the end-of-line comment of an unchanged list item when items are added or removed', () => {
    const { doc } = parseHarness(PATH_LIST);
    const added = serializeHarness(
      setRule(doc, 'r1', { ...RULE, id: 'r1', if: { tool: 'Edit', path: ['a/**', 'b/**', 'd/**'] } }),
    );
    expect(added).toContain('a/** # first glob');
    expect(added).toContain('d/**');
    const removed = serializeHarness(setRule(doc, 'r1', { ...RULE, id: 'r1', if: { tool: 'Edit', path: ['a/**'] } }));
    expect(removed).toContain('a/** # first glob');
    expect(removed).not.toContain('b/**');
  });

  /** Checks that an old list that changes to a single text, or the reverse, still saves the new value. */
  it('setRule still saves a list that becomes a single text', () => {
    const { doc } = parseHarness(PATH_LIST);
    const text = serializeHarness(setRule(doc, 'r1', { ...RULE, id: 'r1', if: { tool: 'Edit', path: 'z/**' } }));
    expect(text).toContain('z/**');
    expect(text).not.toContain('a/**');
  });

  /** Checks that an id that is not in the file changes nothing. */
  it('setRule and deleteRule with an unknown id leave the text as it was', () => {
    const { doc } = parseHarness(ONE_RULE);
    expect(serializeHarness(setRule(doc, 'nope', RULE))).toBe(ONE_RULE);
    expect(serializeHarness(deleteRule(doc, 'nope'))).toBe(ONE_RULE);
  });
});
