/**
 * The side panel for one box of the canvas.
 *
 * The panel lists the rule cards of the chosen box, with an Add rule button and a
 * form for adding or editing a rule. The global rules box also shows the budgets of
 * the harness, read only.
 *
 * Every change goes through `addRule`, `setRule` and `deleteRule` from `schema.ts`,
 * which use the `yaml` library. The panel never builds YAML text itself. A change
 * that would leave the file with an error (for example a repeated rule id) does not
 * reach `onChange`.
 */
import { useMemo, useState } from 'react';
import type { JSX } from 'react';
import type { Document } from 'yaml';
import { addRule, deleteRule, indexOfRule, parseHarness, serializeHarness, setRule } from '../schema';
import type { Harness, Rule } from '../schema';
import { buildGraph } from './buildGraph';
import type { GraphNode } from './buildGraph';
import { RuleCard } from './RuleCard';
import { RuleForm } from './RuleForm';
import type { RuleFormProps } from './RuleForm';

/** What the panel needs from its parent. */
export interface RulePanelProps {
  /** The YAML document of the file. The panel never changes it; it hands back a new one. */
  doc: Document;
  /** The typed content of the same file. */
  harness: Harness;
  /** The id of the chosen box, for example `phase:build` or `global-rules`. */
  nodeId: string;
  /** True when the file cannot be changed. Every control is then disabled. */
  readOnly: boolean;
  /** Called with the new document after an add, an edit or a delete. */
  onChange: (doc: Document) => void;
}

/** What the form does now: nothing, adds a new rule, or edits the rule with an id. */
type Mode = { kind: 'add' } | { kind: 'edit'; id: string } | null;

/**
 * Chooses what a new rule starts with, so the new card stays on the box that the user
 * clicked. A phase box sets `phase`. A role box sets `role`. The global box sets nothing.
 *
 * Args:
 *     node::GraphNode
 *         The chosen box.
 *
 * Returns:
 *     RuleFormProps['preset']
 *         The text for the `phase` or `role` input, or an empty object for the global box.
 */
function presetFor(node: GraphNode): RuleFormProps['preset'] {
  if (node.kind === 'phase') return { phase: node.label };
  if (node.kind === 'role') return { role: node.label };
  return {};
}

/**
 * Shows the rule cards, the add and edit form, and (on the global box) the budgets.
 * Each box gets its own state, so a new box starts with no open form and no message.
 *
 * Args:
 *     props::RulePanelProps
 *         The document, the typed harness, the chosen box, the read only flag and the
 *         change handler.
 *
 * Returns:
 *     JSX.Element
 *         The panel. Its root has the class `rule-panel`.
 */
export function RulePanel(props: RulePanelProps): JSX.Element {
  return <RulePanelBox key={props.nodeId} {...props} />;
}

/**
 * Shows the panel for one box. The parent keys it by the box id, so the form and the
 * message reset when the box changes.
 *
 * Args:
 *     props::RulePanelProps
 *         The document, the typed harness, the chosen box, the read only flag and the
 *         change handler.
 *
 * Returns:
 *     JSX.Element
 *         The panel. Its root has the class `rule-panel`.
 */
function RulePanelBox({ doc, harness, nodeId, readOnly, onChange }: RulePanelProps): JSX.Element {
  const [mode, setMode] = useState<Mode>(null);
  const [error, setError] = useState<string | null>(null);
  const node = useMemo(() => buildGraph(harness).nodes.find((n) => n.id === nodeId), [harness, nodeId]);

  if (!node) {
    return <div className="rule-panel">No box has the id {nodeId}.</div>;
  }

  const rulesById = new Map((harness.rules ?? []).map((rule) => [rule.id, rule]));
  const cards = node.ruleIds.map((id) => rulesById.get(id)).filter((rule): rule is Rule => rule !== undefined);
  const editing = mode?.kind === 'edit' ? (rulesById.get(mode.id) ?? null) : null;
  const title = node.kind === 'global' ? node.label : `${node.kind === 'phase' ? 'Phase' : 'Role'}: ${node.label}`;

  /**
   * Deletes one rule, after it checks that the file still holds the rule.
   *
   * Args:
   *     id::string
   *         The id of the rule on the clicked card.
   */
  function handleDelete(id: string): void {
    if (indexOfRule(doc, id) === -1) {
      setError(`The rule "${id}" is not in the file any more.`);
      return;
    }
    setError(null);
    onChange(deleteRule(doc, id));
  }

  /**
   * Adds the new rule or replaces the edited one. The new file is read again first.
   * If it has an error, such as a repeated id, the message shows and nothing saves.
   *
   * Args:
   *     rule::Rule
   *         The rule from the form. It already passed `RuleSchema`.
   */
  function handleSave(rule: Rule): void {
    let next: Document;
    if (mode?.kind === 'edit') {
      if (indexOfRule(doc, mode.id) === -1) {
        setError(`The rule "${mode.id}" is not in the file any more.`);
        return;
      }
      next = setRule(doc, mode.id, rule);
    } else {
      next = addRule(doc, rule);
    }
    const problems = parseHarness(serializeHarness(next)).errors;
    if (problems.length > 0) {
      setError(problems.map((problem) => problem.message).join(' '));
      return;
    }
    setError(null);
    setMode(null);
    onChange(next);
  }

  return (
    <div
      className="rule-panel select-text"
      style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 8, color: 'var(--nim-text)' }}
    >
      <h3 className="rule-panel-title" style={{ margin: 0 }}>
        {title}
      </h3>
      <div>
        <button
          type="button"
          className="rule-panel-add"
          disabled={readOnly}
          onClick={() => {
            setError(null);
            setMode({ kind: 'add' });
          }}
        >
          Add rule
        </button>
      </div>
      {error !== null && (
        <div className="rule-panel-error" role="alert" style={{ color: 'var(--nim-error)' }}>
          {error}
        </div>
      )}
      {mode !== null && !readOnly && (mode.kind === 'add' || editing !== null) && (
        <RuleForm
          // The key holds the current text of the rule, so a change to the file under
          // an open edit form (for example an undo) opens the form again with the new values.
          key={mode.kind === 'edit' ? `edit:${mode.id}:${JSON.stringify(editing)}` : 'add'}
          initial={editing}
          preset={presetFor(node)}
          phases={harness.phases ?? []}
          roles={Object.keys(harness.roles ?? {})}
          onSave={handleSave}
          onCancel={() => {
            setError(null);
            setMode(null);
          }}
        />
      )}
      {cards.length === 0 && <div className="rule-panel-empty">No rules on this box yet.</div>}
      {cards.map((rule) => (
        <RuleCard
          key={rule.id}
          rule={rule}
          readOnly={readOnly}
          onEdit={() => {
            setError(null);
            setMode({ kind: 'edit', id: rule.id });
          }}
          onDelete={() => handleDelete(rule.id)}
        />
      ))}
      {node.kind === 'global' && Object.keys(harness.budgets ?? {}).length > 0 && (
        <div className="rule-panel-budgets">
          <h4 style={{ margin: 0 }}>Budgets (read only)</h4>
          {Object.entries(harness.budgets ?? {}).map(([name, value]) => (
            <div key={name}>
              {name}: {String(value)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
