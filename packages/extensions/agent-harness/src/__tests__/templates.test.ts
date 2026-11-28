// @vitest-environment node
/**
 * Tests for the 4 starter templates: names, labels, clean parsing and an exact round trip.
 *
 * Each test reads the template text from `TEMPLATES` and checks it with `parseHarness`
 * and `serializeHarness`. No screen is involved.
 */
import { describe, it, expect } from 'vitest';
import { TEMPLATES } from '../templates';
import { parseHarness, serializeHarness } from '../schema';
import { evaluateToolCall } from '@nimbalyst/extension-sdk/harness';

/** Checks the 4 built-in templates. */
describe('templates', () => {
  /**
   * Checks the order, the names and the button labels of the templates.
   *
   * Args:
   *     (none)
   */
  it('has 4 templates with the spec names and labels', () => {
    expect(TEMPLATES.map((t) => [t.name, t.label])).toEqual([
      ['solo-build', 'Solo build'], ['lead-and-children', 'Lead and children'],
      ['read-only-research', 'Read-only research'], ['untrusted-repo', 'Untrusted repo'],
    ]);
  });

  /**
   * Checks that each template parses with no errors.
   *
   * Args:
   *     _n::string
   *         The template name, used only in the test title.
   *     text::string
   *         The template text.
   */
  it.each(TEMPLATES.map((t) => [t.name, t.text] as const))('%s parses with 0 errors', (_n, text) => {
    expect(parseHarness(text).errors).toEqual([]);
  });

  /**
   * Checks that every template parses with no warnings.
   *
   * Args:
   *     _n::string
   *         The template name, used only in the test title.
   *     text::string
   *         The template text.
   */
  it.each(TEMPLATES.map((t) => [t.name, t.text] as const))('%s gives 0 warnings', (_n, text) => {
    expect(parseHarness(text).warnings).toEqual([]);
  });

  /**
   * Checks that `yaml` writes each template back as the same text.
   *
   * Args:
   *     _n::string
   *         The template name, used only in the test title.
   *     text::string
   *         The template text.
   */
  it.each(TEMPLATES.map((t) => [t.name, t.text] as const))('%s round-trips to identical text', (_n, text) => {
    expect(serializeHarness(parseHarness(text).doc)).toBe(text);
  });

  /**
   * Checks that each template `description` equals the description field in its file.
   *
   * Args:
   *     (none)
   */
  it('uses each template description field as the description', () => {
    for (const t of TEMPLATES) expect(parseHarness(t.text).harness!.description).toBe(t.description);
  });

  /**
   * Checks that the git rules of `lead-and-children` catch the common spellings of the
   * command they block (finding M4), and leave other commands alone. A builder runs each
   * call, so `only-opus-git` fires; the lead role skips that rule, so the force-push
   * calls show `no-force-push` alone.
   *
   * Args:
   *     (none)
   */
  it('lead-and-children git rules match options before the subcommand and the +branch force form', () => {
    const harness = parseHarness(TEMPLATES.find((t) => t.name === 'lead-and-children')!.text).harness!;
    const ruleFor = (command: string, role: string) =>
      evaluateToolCall(harness, { tool: 'Bash', input: { command }, cwd: '' }, { role }).ruleId;

    for (const command of [
      'git commit -m x',
      'git -C ../other commit -m x',
      'git -c user.name=x commit -m x',
      'git --no-pager -C ../other push origin main',
      'git --git-dir=../x/.git commit -m x',
      'ls && git -C ../other merge topic',
    ]) expect({ command, ruleId: ruleFor(command, 'builder') }).toEqual({ command, ruleId: 'only-opus-git' });

    for (const command of [
      'git push --force origin main',
      'git push -f origin main',
      'git push origin +main',
      'git -C ../other push origin +main',
      'git -C ../other push --force',
    ]) expect({ command, ruleId: ruleFor(command, 'lead') }).toEqual({ command, ruleId: 'no-force-push' });

    for (const command of [
      'git status',
      'git -C ../other status',
      'git log --oneline -n 3',
      'git -C commit status',
      'echo git commit',
      'git push origin main',
      'git push origin feature-c++',
      'ls -a',
    ]) expect({ command, ruleId: ruleFor(command, 'lead') }).toEqual({ command, ruleId: undefined });
  });
});
