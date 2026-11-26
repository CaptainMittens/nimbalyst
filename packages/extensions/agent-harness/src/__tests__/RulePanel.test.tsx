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
import type { Rule } from '../schema';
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
 *     options::{ readOnly?: boolean; doc?: Document }
 *         `readOnly` turns the panel read only. `doc` replaces the document, so a test
 *         can show a panel whose file no longer holds a rule.
 *
 * Returns:
 *     { onChange: ReturnType<typeof vi.fn>; container: HTMLElement }
 *         The spy that receives each new document, and the root of the rendered panel.
 */
function renderPanel(nodeId: string, options: { readOnly?: boolean; doc?: Document } = {}) {
  const onChange = vi.fn();
  const { container } = render(
    <RulePanel
      doc={options.doc ?? DOC}
      harness={HARNESS}
      nodeId={nodeId}
      readOnly={options.readOnly ?? false}
      onChange={onChange}
    />,
  );
  return { onChange, container };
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
    expect(onChange).toHaveBeenCalledTimes(1);
    const text = serializeHarness(onChange.mock.calls[0][0] as Document);
    expect(text).not.toContain('plan-before-edit');
    expect(text).toContain('only-opus-git');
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
    expect(screen.getByRole('alert').textContent).toMatch(/plan-before-edit/);
  });

  /** A new rule cannot take the id of a rule that the file already has. */
  it('a new rule with an id that the file already has does not save', () => {
    const { onChange } = renderPanel('global-rules');
    openAddForm({ id: 'only-opus-git' });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/only-opus-git/);
  });
});
