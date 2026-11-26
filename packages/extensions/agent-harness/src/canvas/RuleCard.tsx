/**
 * One rule shown as a card in the side panel.
 *
 * The card shows when the rule applies, which conditions must hold, what the rule
 * does, and a chip for how strong it is (wall, warn or log). Edit and Delete buttons
 * sit on the card. With `readOnly` both buttons are disabled.
 */
import type { CSSProperties, JSX } from 'react';
import type { Rule } from '../schema';

/** What the card needs from its parent. */
export interface RuleCardProps {
  /** The rule to show. */
  rule: Rule;
  /** True when the file cannot be changed. Edit and Delete are then disabled. */
  readOnly: boolean;
  /** Called when the user clicks Edit. */
  onEdit: () => void;
  /** Called when the user clicks Delete. */
  onDelete: () => void;
}

/** The colour of the strength chip for each strength. */
const STRENGTH_COLOUR: Record<Rule['strength'], string> = {
  wall: 'var(--nim-error)',
  warn: 'var(--nim-warning)',
  log: 'var(--nim-text-muted)',
};

/**
 * Writes the condition map of a rule as one short line of plain words.
 *
 * Args:
 *     condition::Record<string, unknown>
 *         The `if` map of the rule.
 *
 * Returns:
 *     string
 *         For example `tool: Bash, command: ^git push`. A list shows its items joined
 *         with commas. An empty map gives `no condition`.
 */
function describeCondition(condition: Record<string, unknown>): string {
  const parts = Object.entries(condition).map(([key, value]) => {
    const text = Array.isArray(value) ? value.join(', ') : typeof value === 'object' ? JSON.stringify(value) : String(value);
    return `${key}: ${text}`;
  });
  return parts.length > 0 ? parts.join(' | ') : 'no condition';
}

/**
 * Shows one rule as a card with its When, If and Then lines, its strength chip, and
 * the Edit and Delete buttons.
 *
 * Args:
 *     props::RuleCardProps
 *         The rule, the read only flag and the two click handlers.
 *
 * Returns:
 *     JSX.Element
 *         The card. Its root has the class `rule-card` and a `data-rule-id` attribute.
 */
export function RuleCard({ rule, readOnly, onEdit, onDelete }: RuleCardProps): JSX.Element {
  const chip: CSSProperties = {
    color: STRENGTH_COLOUR[rule.strength],
    border: `1px solid ${STRENGTH_COLOUR[rule.strength]}`,
    borderRadius: 999,
    padding: '0 8px',
    fontSize: 12,
  };
  return (
    <div
      className="rule-card select-text"
      data-rule-id={rule.id}
      style={{
        border: '1px solid var(--nim-border)',
        borderRadius: 8,
        background: 'var(--nim-bg-secondary)',
        color: 'var(--nim-text)',
        padding: 8,
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <strong className="rule-card-id">{rule.id}</strong>
        <span className="rule-card-strength" data-strength={rule.strength} style={chip}>
          {rule.strength}
        </span>
      </div>
      <div className="rule-card-when">When: {rule.when}</div>
      <div className="rule-card-if">If: {describeCondition(rule.if)}</div>
      <div className="rule-card-then">Then: {rule.then}</div>
      <div className="rule-card-reason" style={{ color: 'var(--nim-text-muted)' }}>
        {rule.reason}
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" className="rule-card-edit" aria-label={`Edit ${rule.id}`} disabled={readOnly} onClick={onEdit}>
          Edit
        </button>
        <button type="button" className="rule-card-delete" aria-label={`Delete ${rule.id}`} disabled={readOnly} onClick={onDelete}>
          Delete
        </button>
      </div>
    </div>
  );
}
