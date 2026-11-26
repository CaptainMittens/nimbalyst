// @vitest-environment node
/**
 * Tests for finding candidate rule lines in a markdown file.
 *
 * Each test calls `lineCandidates` with plain text. No file, screen or network is
 * involved.
 */
import { describe, it, expect } from 'vitest';
import { lineCandidates } from '../import/lineCandidates';
import { PUSHING_MD } from './fixtures/pushingMd';

/** The file name that every test passes in. */
const FILE = 'rules/pushing.md';

/** Checks that rule-like lines of a markdown file are found as candidates. */
describe('lineCandidates', () => {
  /**
   * Checks that the shared sample file gives exactly its 2 rule lines.
   *
   * Args:
   *     (none)
   *
   * Returns:
   *     void
   *         The test fails when the result differs from line 7 and line 14.
   */
  it('returns exactly the 2 candidates of the fixture', () => {
    expect(lineCandidates(PUSHING_MD, FILE)).toEqual([
      {
        id: 'rules/pushing.md:7',
        file: FILE,
        line: 7,
        text: 'Never force-push, and never rewrite history on a shared branch.',
        keyword: 'never',
      },
      {
        id: 'rules/pushing.md:14',
        file: FILE,
        line: 14,
        text: 'Always run the tests before a push.',
        keyword: 'always',
      },
    ]);
  });

  /**
   * Checks that the heading on line 5 and the code fence line 10 give no candidate.
   *
   * Args:
   *     (none)
   *
   * Returns:
   *     void
   *         The test fails when a candidate has line 5 or line 10.
   */
  it('skips lines inside a code fence and headings', () => {
    const lines = lineCandidates(PUSHING_MD, FILE).map((c) => c.line);
    expect(lines).not.toContain(5);
    expect(lines).not.toContain(10);
  });

  /**
   * Checks that a numbered marker and a quote marker are removed from the text, and
   * that the keyword is the lower case match.
   *
   * Args:
   *     (none)
   *
   * Returns:
   *     void
   *         The test fails when a marker stays in the text or the keyword is wrong.
   */
  it('strips a list marker, a numbered marker and a quote marker', () => {
    const md = ['1. Do not push on Friday.', '', '> Only Opus may commit.', '', '* Must sign.'].join('\n');
    const result = lineCandidates(md, FILE);
    expect(result.map((c) => [c.text, c.keyword])).toEqual([
      ['Do not push on Friday.', 'do not'],
      ['Only Opus may commit.', 'only'],
      ['Must sign.', 'must'],
    ]);
  });

  /**
   * Checks that stacked markers, a task box, a plus bullet and a number with a
   * bracket are all removed, so no marker reaches the rule reason.
   *
   * Args:
   *     (none)
   *
   * Returns:
   *     void
   *         The test fails when any marker stays in the text.
   */
  it('strips stacked markers, a task box, a plus bullet and a 1) number', () => {
    const md = ['> - Never a.', '', '- > Never b.', '', '>> Never c.', '', '- [ ] Never d.', '', '+ Must e.', '', '1) Must f.'].join('\n');
    expect(lineCandidates(md, FILE).map((c) => c.text)).toEqual([
      'Never a.', 'Never b.', 'Never c.', 'Never d.', 'Must e.', 'Must f.',
    ]);
  });

  /**
   * Checks that line 3 of the sample file, which has no rule word, is not returned.
   *
   * Args:
   *     (none)
   *
   * Returns:
   *     void
   *         The test fails when a candidate has line 3.
   */
  it('a line with no keyword gives no candidate', () => {
    const lines = lineCandidates(PUSHING_MD, FILE).map((c) => c.line);
    expect(lines).not.toContain(3);
  });

  /**
   * Checks that a file with Windows line endings gives the same line numbers and
   * leaves no carriage return in the text.
   *
   * Args:
   *     (none)
   *
   * Returns:
   *     void
   *         The test fails when the lines differ from 7 and 14 or a text holds `\r`.
   */
  it('Windows line endings give the same candidates', () => {
    const result = lineCandidates(PUSHING_MD.replace(/\n/g, '\r\n'), FILE);
    expect(result.map((c) => c.line)).toEqual([7, 14]);
    expect(result.some((c) => c.text.includes('\r'))).toBe(false);
  });
});
