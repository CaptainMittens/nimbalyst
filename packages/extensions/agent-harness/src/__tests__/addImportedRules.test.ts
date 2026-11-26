// @vitest-environment node
/**
 * Tests for `addImportedRules`: adding exact rules and ticked candidates to a
 * harness document.
 *
 * Each test builds a document from plain text, adds rules, then reads the saved
 * text back with `parseHarness`. No screen is involved.
 */
import { describe, expect, it } from 'vitest';
import { parseHarness, serializeHarness } from '../schema';
import type { Rule } from '../schema';
import type { Candidate } from '../import/lineCandidates';
import { addImportedRules } from '../import/addImportedRules';

/** A 6-line harness (one comment line) that the tests add rules to. */
const SIX_WITH_COMMENT = ['# note', 'harness: demo', 'version: 1', 'phases:', '  - plan', '  - build', ''].join('\n');

/** A harness that already holds a rule with the id `imported-pushing-7`. */
const WITH_EXISTING = [
  'harness: demo', 'version: 1', 'rules:', '  - id: imported-pushing-7', '    when: before-tool',
  '    if: {}', '    then: deny', '    reason: old', '    strength: log', '',
].join('\n');

/** One ticked candidate from a rules file. */
const CAND: Candidate = {
  id: 'rules/pushing.md:7',
  file: 'rules/pushing.md',
  line: 7,
  text: 'Never force-push, and never rewrite history on a shared branch.',
  keyword: 'never',
};

/** A rule that an exact import could give. */
const EXACT_RULE: Rule = {
  id: 'deny-rm', when: 'before-tool', if: { tool: 'Bash', command: '^rm\\b' }, then: 'deny', reason: 'no rm', strength: 'wall',
};

/**
 * Adds the input to a document made from `text`, saves it and reads it back.
 *
 * Args:
 *     text::string
 *         The harness text to start from.
 *     input::{ rules: Rule[]; candidates: Candidate[] }
 *         The rules and candidates to add.
 *
 * Returns:
 *     Rule[]
 *         The rules of the re-read file, in file order.
 */
function addAndReadBack(text: string, input: { rules: Rule[]; candidates: Candidate[] }): Rule[] {
  const next = addImportedRules(parseHarness(text).doc, input);
  return parseHarness(serializeHarness(next)).harness?.rules ?? [];
}

/** Checks how imported rule candidates are added to a harness file. */
describe('addImportedRules', () => {
  /** Checks that a candidate becomes a placeholder rule at log strength. */
  it('one candidate becomes one log-strength rule', () => {
    const rules = addAndReadBack(SIX_WITH_COMMENT, { rules: [], candidates: [CAND] });
    expect(rules).toEqual([
      {
        id: 'imported-pushing-7', when: 'before-tool', if: {}, then: 'deny', reason: CAND.text,
        strength: 'log', source: 'rules/pushing.md:7',
      },
    ]);
  });

  /** Checks that the same candidate added again gets a numbered id. */
  it('the same candidate twice gets a numbered id', () => {
    const ids = addAndReadBack(SIX_WITH_COMMENT, { rules: [], candidates: [CAND, CAND, CAND] }).map((r) => r.id);
    expect(ids).toEqual(['imported-pushing-7', 'imported-pushing-7-2', 'imported-pushing-7-3']);
  });

  /** Checks that an exact rule keeps its own id and fields. */
  it('exact rules are added unchanged', () => {
    const rules = addAndReadBack(SIX_WITH_COMMENT, { rules: [EXACT_RULE], candidates: [] });
    expect(rules).toEqual([EXACT_RULE]);
  });

  /** Checks that a comment in the input document is still in the saved text. */
  it('a comment in the input is still in the output', () => {
    const next = addImportedRules(parseHarness(SIX_WITH_COMMENT).doc, { rules: [EXACT_RULE], candidates: [CAND] });
    expect(serializeHarness(next)).toContain('# note');
  });

  /** Checks that an id already in the file is not reused. */
  it('an id that already exists in the file gets a suffix', () => {
    const rules = addAndReadBack(WITH_EXISTING, { rules: [], candidates: [CAND] });
    expect(rules.map((r) => r.id)).toEqual(['imported-pushing-7', 'imported-pushing-7-2']);
  });

  /** Checks that a file name with capitals and spaces still gives a valid id. */
  it('a file name that is not kebab-case still gives an id the schema accepts', () => {
    const odd: Candidate = { ...CAND, id: 'docs\\My Rules.v2.md:3', file: 'docs\\My Rules.v2.md', line: 3 };
    const parsed = parseHarness(
      serializeHarness(addImportedRules(parseHarness(SIX_WITH_COMMENT).doc, { rules: [], candidates: [odd] })),
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.harness?.rules?.[0].id).toBe('imported-my-rules-v2-3');
  });

  /** Checks that the input document does not change. */
  it('the input document is not changed', () => {
    const doc = parseHarness(SIX_WITH_COMMENT).doc;
    const before = serializeHarness(doc);
    addImportedRules(doc, { rules: [EXACT_RULE], candidates: [CAND] });
    expect(serializeHarness(doc)).toBe(before);
  });
});
