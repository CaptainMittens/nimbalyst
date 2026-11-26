/**
 * Tests for the rule side panel: the cards of one box, delete, add, edit, the
 * plain text condition inputs, and the checks that stop a bad rule from saving.
 *
 * Every test reads the Document that the panel hands to `onChange` back through
 * `parseHarness`, so the tests check what lands in the file, not how the panel looks.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as rtl from '@testing-library/react';
import type { Document } from 'yaml';
import { RulePanel } from '../canvas/RulePanel';
import { parseHarness, serializeHarness } from '../schema';
import type { Harness, Rule } from '../schema';
import { TEMPLATES } from '../templates';

const { render, screen, fireEvent, cleanup, within } = rtl;

/** The lead-and-children template, read into a document and a typed harness. */
const PARSED = parseHarness(TEMPLATES.find((t) => t.name === 'lead-and-children')!.text);
const DOC = PARSED.doc;
const HARNESS = PARSED.harness!;

afterEach(cleanup);

/**
 * Shows the panel for one box of the lead-and-children harness.
 *
 * Args:
 *     nodeId::string
 *         The id of the box, for example `phase:build`.
 *     options::{ readOnly?: boolean; doc?: Document; harness?: Harness }
 *         `readOnly` turns the panel read only. `doc` replaces the document, so a test
 *         can show a panel whose file no longer holds a rule. `harness` replaces the
 *         typed content in the same way.
 *
 * Returns:
 *     { onChange: ReturnType<typeof vi.fn>; container: HTMLElement; show: (nodeId: string, doc?: Document, harness?: Harness) => void }
 *         The spy that receives each new document, the root of the rendered panel, and
 *         `show`, which draws the same panel again with a new box, document or harness
 *         (the way the parent does after a change to the file).
 */
function renderPanel(nodeId: string, options: { readOnly?: boolean; doc?: Document; harness?: Harness } = {}) {
  const onChange = vi.fn();
  const panel = (id: string, doc: Document, harness: Harness) => (
    <RulePanel doc={doc} harness={harness} nodeId={id} readOnly={options.readOnly ?? false} onChange={onChange} />
  );
  const { container, rerender } = render(panel(nodeId, options.doc ?? DOC, options.harness ?? HARNESS));
  const show = (id: string, doc: Document = options.doc ?? DOC, harness: Harness = options.harness ?? HARNESS) =>
    rerender(panel(id, doc, harness));
  return { onChange, container, show };
}

/**
 * Makes a copy of the lead-and-children file with one change, and reads it back.
 *
 * Args:
 *     change::(doc: Document) => void
 *         Changes the copy of the document.
 *
 * Returns:
 *     { doc: Document; harness: Harness }
 *         The changed document and its re-parsed typed content.
 */
function changedFile(change: (doc: Document) => void): { doc: Document; harness: Harness } {
  const doc = PARSED.doc.clone();
  change(doc);
  return { doc, harness: parseHarness(serializeHarness(doc)).harness! };
}

/**
 * Finds the card of one rule.
 *
 * Args:
 *     container::HTMLElement
 *         The root of the rendered panel.
 *     id::string
 *         The rule id.
 *
 * Returns:
 *     HTMLElement
 *         The card element. The test fails when no card has that rule id.
 */
function cardOf(container: HTMLElement, id: string): HTMLElement {
  const card = container.querySelector<HTMLElement>(`.rule-card[data-rule-id="${id}"]`);
  expect(card).not.toBeNull();
  return card!;
}

/**
 * Types text into the input that has a label.
 *
 * Args:
 *     label::string
 *         The exact label text, for example `reason`.
 *     value::string
 *         The text to type.
 */
function fill(label: string, value: string): void {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

/**
 * Opens the add form and fills the five rule fields for a `before-tool` rule.
 *
 * Args:
 *     fields::{ id: string; then?: string; strength?: string; reason?: string }
 *         The values to type. Missing ones use `deny`, `wall` and `no`.
 */
function openAddForm(fields: { id: string; then?: string; strength?: string; reason?: string }): void {
  fireEvent.click(screen.getByRole('button', { name: /add rule/i }));
  fill('Id', fields.id);
  fill('When', 'before-tool');
  fill('Then', fields.then ?? 'deny');
  fill('Strength', fields.strength ?? 'wall');
  fill('Reason', fields.reason ?? 'no');
}

/**
 * Reads the document that the panel gave to `onChange` back as a harness file.
 *
 * Args:
 *     onChange::ReturnType<typeof vi.fn>
 *         The spy from `renderPanel`. It must have exactly 1 call.
 *
 * Returns:
 *     ReturnType<typeof parseHarness>
 *         The re-parsed file with its errors and typed harness.
 */
function savedFile(onChange: ReturnType<typeof vi.fn>) {
  expect(onChange).toHaveBeenCalledTimes(1);
  return parseHarness(serializeHarness(onChange.mock.calls[0][0] as Document));
}

/**
 * Finds a rule in a saved file.
 *
 * Args:
 *     file::ReturnType<typeof parseHarness>
 *         The re-parsed file.
 *     id::string
 *         The rule id.
 *
 * Returns:
 *     Rule
 *         The rule. The test fails when the file has no such rule.
 */
function ruleOf(file: ReturnType<typeof parseHarness>, id: string): Rule {
  const rule = file.harness?.rules?.find((r) => r.id === id);
  expect(rule).toBeDefined();
  return rule!;
}

/** Checks the rule panel: the cards and the edits for one box of the canvas. */
describe('RulePanel', () => {
  /** The box for the build phase holds the plan-before-edit card and no card for a global rule. */
  it('node phase:build lists a card for plan-before-edit', () => {
    const { container } = renderPanel('phase:build');
    const ids = Array.from(container.querySelectorAll('.rule-card')).map((el) => el.getAttribute('data-rule-id'));
    expect(ids).toContain('plan-before-edit');
    expect(ids).not.toContain('only-opus-git');
  });

  /** Delete on a card removes only that rule from the document. */
  it('Delete on a card calls onChange with a Document that has no plan-before-edit', () => {
    const { onChange, container } = renderPanel('phase:build');
    fireEvent.click(within(cardOf(container, 'plan-before-edit')).getByRole('button', { name: /^Delete / }));
    const file = savedFile(onChange);
    expect(file.errors).toEqual([]);
    expect(file.harness?.rules?.map((r) => r.id)).toEqual(HARNESS.rules!.map((r) => r.id).filter((id) => id !== 'plan-before-edit'));
  });

  /** Success criterion 9: a read only panel cannot add, edit or delete. */
  it('with readOnly the Add rule button is disabled', () => {
    renderPanel('phase:build', { readOnly: true });
    expect((screen.getByRole('button', { name: /add rule/i }) as HTMLButtonElement).disabled).toBe(true);
    const others = [...screen.getAllByRole('button', { name: /^Delete / }), ...screen.getAllByRole('button', { name: /^Edit / })];
    expect(others.length).toBeGreaterThan(0);
    expect(others.every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
  });

  /** A new rule goes to the file with only the condition keys that the user filled in. */
  it('Add rule then Save calls onChange with the new rule in the file', () => {
    const { onChange } = renderPanel('global-rules');
    openAddForm({ id: 'my-rule' });
    fill('tool', 'Bash');
    fill('command', '^git push');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    const file = savedFile(onChange);
    expect(file.errors).toEqual([]);
    expect(ruleOf(file, 'my-rule').if).toEqual({ tool: 'Bash', command: '^git push' });
  });

  /** The role keys always save as a list, and a comma splits the text into words. */
  it('a comma list becomes a list', () => {
    const { onChange } = renderPanel('global-rules');
    openAddForm({ id: 'my-rule' });
    fill('role_not', 'lead, ship');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    const file = savedFile(onChange);
    expect(file.errors).toEqual([]);
    expect(ruleOf(file, 'my-rule').if).toEqual({ role_not: ['lead', 'ship'] });
  });

  /** A text that cannot be a regular expression never reaches the file. */
  it('a command that is not a valid regular expression does not save', () => {
    const { onChange } = renderPanel('global-rules');
    openAddForm({ id: 'my-rule' });
    fill('command', '(');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/regular expression/);
  });

  /** A rule for another moment shows no condition inputs and keeps its `if` map as it was. */
  it('editing a rule whose when is not before-tool keeps its if', () => {
    const { onChange, container } = renderPanel('global-rules');
    fireEvent.click(within(cardOf(container, 'no-wait-for-next')).getByRole('button', { name: /^Edit / }));
    expect(screen.queryByLabelText('tool')).toBeNull();
    fill('Reason', 'Start the next step.');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    const rule = ruleOf(savedFile(onChange), 'no-wait-for-next');
    expect(rule.reason).toBe('Start the next step.');
    expect(rule.if).toEqual({ next_step_known: true });
  });

  /** The rule `allow` is only valid as a wall, so the form must not save allow with log. */
  it('a form with then allow and strength log does not save', () => {
    const { onChange } = renderPanel('global-rules');
    openAddForm({ id: 'my-rule', then: 'allow', strength: 'log' });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('strength: A rule with then: allow needs strength: wall');
  });

  /** An edit puts the new rule in the old place and keeps the fields the form does not show. */
  it('Edit then Save replaces the rule in place', () => {
    const { onChange, container } = renderPanel('phase:build');
    fireEvent.click(within(cardOf(container, 'plan-before-edit')).getByRole('button', { name: /^Edit / }));
    fill('Reason', 'Plan first.');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    const file = savedFile(onChange);
    expect(file.errors).toEqual([]);
    expect(file.harness?.rules?.map((r) => r.id)).toEqual(HARNESS.rules!.map((r) => r.id));
    expect(ruleOf(file, 'plan-before-edit').reason).toBe('Plan first.');
    expect(ruleOf(file, 'plan-before-edit').if).toEqual({ tool: ['Edit', 'Write'], phase_before: 'build' });
  });

  /** A rule that the file no longer holds is not deleted, because the edit helpers would do nothing. */
  it('Delete on a card whose rule is missing from the file does not call onChange', () => {
    const withoutRule = PARSED.doc.clone();
    withoutRule.deleteIn(['rules', HARNESS.rules!.findIndex((r) => r.id === 'plan-before-edit')]);
    const { onChange, container } = renderPanel('phase:build', { doc: withoutRule });
    fireEvent.click(within(cardOf(container, 'plan-before-edit')).getByRole('button', { name: /^Delete / }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('The rule "plan-before-edit" is not in the file any more.');
  });

  /** A new rule cannot take the id of a rule that the file already has. */
  it('a new rule with an id that the file already has does not save', () => {
    const { onChange } = renderPanel('global-rules');
    openAddForm({ id: 'only-opus-git' });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/only-opus-git/);
  });

  /** A rule added on a phase box starts on that phase, so the new card stays on the box the user clicked. */
  it('a rule added on a phase box saves with that phase and the box lists it', () => {
    const { onChange, container, show } = renderPanel('phase:build');
    openAddForm({ id: 'my-rule' });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    const file = savedFile(onChange);
    expect(file.errors).toEqual([]);
    expect((ruleOf(file, 'my-rule').if as { phase?: unknown }).phase).toBe('build');
    show('phase:build', onChange.mock.calls[0][0] as Document, file.harness!);
    cardOf(container, 'my-rule');
  });

  /** A rule added on a role box starts with that role as a list. */
  it('a rule added on a role box saves with that role in a list', () => {
    const { onChange } = renderPanel('role:scout');
    openAddForm({ id: 'my-rule' });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(ruleOf(savedFile(onChange), 'my-rule').if).toEqual({ role: ['scout'] });
  });

  /** A rule added on the global box starts with no condition. */
  it('a rule added on the global box saves with an empty condition', () => {
    const { onChange } = renderPanel('global-rules');
    openAddForm({ id: 'my-rule' });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(ruleOf(savedFile(onChange), 'my-rule').if).toEqual({});
  });

  /** A new id on an edited rule renames it and leaves it where it was in the list. */
  it('renaming a rule keeps its place in the file', () => {
    const { onChange, container } = renderPanel('phase:build');
    fireEvent.click(within(cardOf(container, 'plan-before-edit')).getByRole('button', { name: /^Edit / }));
    fill('Id', 'plan-first');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    const file = savedFile(onChange);
    expect(file.errors).toEqual([]);
    expect(file.harness?.rules?.map((r) => r.id)).toEqual(HARNESS.rules!.map((r) => (r.id === 'plan-before-edit' ? 'plan-first' : r.id)));
  });

  /** A rename onto the id of another rule would repeat an id, so nothing saves. */
  it('renaming a rule to an id that another rule has does not save', () => {
    const { onChange, container } = renderPanel('phase:build');
    fireEvent.click(within(cardOf(container, 'plan-before-edit')).getByRole('button', { name: /^Edit / }));
    fill('Id', 'only-opus-git');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/only-opus-git/);
  });

  /** A phase that the harness does not have is an error in the file, so nothing saves. */
  it('a rule for an unknown phase does not save', () => {
    const { onChange } = renderPanel('global-rules');
    openAddForm({ id: 'my-rule' });
    fill('phase', 'nope');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/"nope" is not in phases/);
  });

  /** The `role` key is always a list in the file, even for one name. */
  it('a single role value saves as a list', () => {
    const { onChange } = renderPanel('global-rules');
    openAddForm({ id: 'my-rule' });
    fill('role', 'lead');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(ruleOf(savedFile(onChange), 'my-rule').if).toEqual({ role: ['lead'] });
  });

  /** Empty words between commas drop out of the list. */
  it('a list with an empty word between commas saves the other words', () => {
    const { onChange } = renderPanel('global-rules');
    openAddForm({ id: 'my-rule' });
    fill('role_not', 'lead, , ship');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(ruleOf(savedFile(onChange), 'my-rule').if).toEqual({ role_not: ['lead', 'ship'] });
  });

  /** A command of only spaces is an empty input, so its key stays out of the file. */
  it('a command of only spaces leaves the command key out', () => {
    const { onChange } = renderPanel('global-rules');
    openAddForm({ id: 'my-rule' });
    fill('command', '   ');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(ruleOf(savedFile(onChange), 'my-rule').if).toEqual({});
  });

  /** A brace glob holds a comma inside its braces. An edit of the reason alone must leave `path` as it was. */
  it('editing only the reason of a rule with a brace glob path keeps the path whole', () => {
    const index = HARNESS.rules!.findIndex((r) => r.id === 'plan-before-edit');
    const file = changedFile((doc) => doc.setIn(['rules', index, 'if', 'path'], 'src/**/*.{ts,tsx}'));
    const { onChange, container } = renderPanel('phase:build', file);
    fireEvent.click(within(cardOf(container, 'plan-before-edit')).getByRole('button', { name: /^Edit / }));
    fill('Reason', 'Plan first.');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    const saved = ruleOf(savedFile(onChange), 'plan-before-edit');
    expect(saved.reason).toBe('Plan first.');
    expect(saved.if).toEqual({ tool: ['Edit', 'Write'], path: 'src/**/*.{ts,tsx}', phase_before: 'build' });
  });

  /** A path stored as a one item list with a brace glob shows as one item and saves back as one item. */
  it('editing a rule whose path is a one item list with a brace glob keeps that one item', () => {
    const index = HARNESS.rules!.findIndex((r) => r.id === 'plan-before-edit');
    const file = changedFile((doc) => doc.setIn(['rules', index, 'if', 'path'], doc.createNode(['src/**/*.{ts,tsx}'])));
    const { onChange, container } = renderPanel('phase:build', file);
    fireEvent.click(within(cardOf(container, 'plan-before-edit')).getByRole('button', { name: /^Edit / }));
    expect((screen.getByLabelText('path') as HTMLInputElement).value).toBe('src/**/*.{ts,tsx}');
    fill('Reason', 'Plan first.');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(ruleOf(savedFile(onChange), 'plan-before-edit').if.path).toEqual(['src/**/*.{ts,tsx}']);
  });

  /** A comma outside braces still splits, and a comma inside braces, nested or not, does not. */
  it('typing a brace glob and a second item in a new rule gives two items', () => {
    const { onChange } = renderPanel('global-rules');
    openAddForm({ id: 'my-rule' });
    fill('path', 'src/**/*.{ts,tsx}, docs/**');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(ruleOf(savedFile(onChange), 'my-rule').if).toEqual({ path: ['src/**/*.{ts,tsx}', 'docs/**'] });
  });

  /** A nested brace glob stays whole, and a brace that never closes splits as before. */
  it('a nested brace glob stays whole and an unclosed brace splits at its comma', () => {
    const nested = renderPanel('global-rules');
    openAddForm({ id: 'nested-rule' });
    fill('path', 'a/{b,{c,d}}/*, e/**');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(ruleOf(savedFile(nested.onChange), 'nested-rule').if).toEqual({ path: ['a/{b,{c,d}}/*', 'e/**'] });
    cleanup();
    const open = renderPanel('global-rules');
    openAddForm({ id: 'open-rule' });
    fill('path', 'a/{b,c');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(ruleOf(savedFile(open.onChange), 'open-rule').if).toEqual({ path: ['a/{b', 'c'] });
  });

  /** A field that was a list in the file stays a list after an edit, even with one value. */
  it('editing a rule keeps a one value list as a list', () => {
    const index = HARNESS.rules!.findIndex((r) => r.id === 'plan-before-edit');
    const file = changedFile((doc) => doc.setIn(['rules', index, 'if', 'tool'], doc.createNode(['Edit'])));
    const { onChange, container } = renderPanel('phase:build', file);
    fireEvent.click(within(cardOf(container, 'plan-before-edit')).getByRole('button', { name: /^Edit / }));
    fill('Reason', 'Plan first.');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(ruleOf(savedFile(onChange), 'plan-before-edit').if).toEqual({ tool: ['Edit'], phase_before: 'build' });
  });

  /** The form does not show `locked` and `source`, and an edit must not drop them. */
  it('editing a rule keeps its locked and source fields', () => {
    const index = HARNESS.rules!.findIndex((r) => r.id === 'protect-harness');
    const file = changedFile((doc) => doc.setIn(['rules', index, 'source'], 'imported:CLAUDE.md'));
    const { onChange, container } = renderPanel('global-rules', file);
    fireEvent.click(within(cardOf(container, 'protect-harness')).getByRole('button', { name: /^Edit / }));
    fill('Reason', 'Hands off.');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    const rule = ruleOf(savedFile(onChange), 'protect-harness');
    expect(rule.locked).toBe(true);
    expect(rule.source).toBe('imported:CLAUDE.md');
  });

  /** When the file changes under an open edit form (for example an undo), Save must not bring the old values back. */
  it('an open edit form follows a change to its rule in the file', () => {
    const { onChange, container, show } = renderPanel('phase:build');
    fireEvent.click(within(cardOf(container, 'plan-before-edit')).getByRole('button', { name: /^Edit / }));
    const index = HARNESS.rules!.findIndex((r) => r.id === 'plan-before-edit');
    const file = changedFile((doc) => doc.setIn(['rules', index, 'reason'], 'Changed elsewhere.'));
    show('phase:build', file.doc, file.harness);
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(ruleOf(savedFile(onChange), 'plan-before-edit').reason).toBe('Changed elsewhere.');
  });

  /** A message from a failed save goes away when the user starts to edit another rule. */
  it('starting an edit clears the message of an earlier failed save', () => {
    const { container } = renderPanel('global-rules');
    openAddForm({ id: 'only-opus-git' });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(screen.getByRole('alert').textContent).toMatch(/only-opus-git/);
    fireEvent.click(within(cardOf(container, 'no-wait-for-next')).getByRole('button', { name: /^Edit / }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  /** A new box starts with no open form. */
  it('showing another box closes the open form', () => {
    const { show } = renderPanel('phase:build');
    fireEvent.click(screen.getByRole('button', { name: /add rule/i }));
    expect(screen.queryByLabelText('Id')).not.toBeNull();
    show('global-rules');
    expect(screen.queryByLabelText('Id')).toBeNull();
  });

  /** The global box lists the budgets of the file. */
  it('the global box shows the budgets', () => {
    const { container } = renderPanel('global-rules');
    const text = container.querySelector('.rule-panel-budgets')?.textContent ?? '';
    expect(text).toContain('children_at_once: 4');
    expect(text).toContain('max_cost_usd: 25');
  });

  /** A file with no budgets shows no Budgets header. */
  it('the global box shows no Budgets header when the file has no budgets', () => {
    const file = changedFile((doc) => {
      doc.delete('budgets');
    });
    renderPanel('global-rules', file);
    expect(screen.queryByText(/Budgets/)).toBeNull();
  });
});
