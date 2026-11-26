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
import { useEffect, useMemo, useState } from 'react';
import type { JSX } from 'react';
import type { Document } from 'yaml';
import { addRule, deleteRule, parseHarness, serializeHarness, setRule } from '../schema';
import type { Harness, Rule } from '../schema';
import { buildGraph } from './buildGraph';
import { RuleCard } from './RuleCard';
import { RuleForm } from './RuleForm';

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
 * Checks whether the document holds a rule with an id. `setRule` and `deleteRule`
 * do nothing when the id is missing, so the panel asks first.
 *
 * Args:
 *     doc::Document
 *         The document to read.
 *     id::string
 *         The rule id.
 *
 * Returns:
 *     boolean
 *         True when the rules list of the document has a rule with that id.
 */
function fileHasRule(doc: Document, id: string): boolean {
  const rules = (doc.toJS() as { rules?: { id?: unknown }[] } | null)?.rules;
  return Array.isArray(rules) && rules.some((rule) => rule?.id === id);
}

/**
 * Shows the rule cards, the add and edit form, and (on the global box) the budgets.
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
export function RulePanel({ doc, harness, nodeId, readOnly, onChange }: RulePanelProps): JSX.Element {
  const [mode, setMode] = useState<Mode>(null);
  const [error, setError] = useState<string | null>(null);
  const node = useMemo(() => buildGraph(harness).nodes.find((n) => n.id === nodeId), [harness, nodeId]);

  // A new box starts with no open form and no message.
  useEffect(() => {
    setMode(null);
    setError(null);
  }, [nodeId]);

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
    if (!fileHasRule(doc, id)) {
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
      if (!fileHasRule(doc, mode.id)) {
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
          key={mode.kind === 'edit' ? `edit:${mode.id}` : 'add'}
          initial={editing}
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
      {node.kind === 'global' && (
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
