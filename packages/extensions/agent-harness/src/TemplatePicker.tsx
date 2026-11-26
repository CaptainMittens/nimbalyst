/**
 * The template picker: one button for each starter template of a new `.harness` file.
 *
 * The editor shows this picker when the file is empty. A click on a button hands the
 * full text of that template to the editor, which writes it into the file. When the
 * file is read only, every button is disabled and a click does nothing.
 */
import { useId } from 'react';
import type { JSX } from 'react';
import { TEMPLATES } from './templates';

/**
 * Shows the 4 starter templates as buttons. Each button shows the label and the
 * description of one template.
 *
 * Args:
 *     props::{ readOnly: boolean; onPick: (text: string) => void }
 *         `readOnly` disables every button. `onPick` receives the full text of the
 *         template that the user clicked.
 *
 * Returns:
 *     JSX.Element
 *         The picker, with the class `harness-template-picker` on its root.
 */
export function TemplatePicker(props: { readOnly: boolean; onPick: (text: string) => void }): JSX.Element {
  const { readOnly, onPick } = props;
  // A prefix for the description ids, unique to this picker, so a screen reader reads
  // the label as the button's name and the description as its extra detail.
  const idPrefix = useId();
  return (
    <div
      className="harness-template-picker select-text"
      style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 16, maxWidth: 480 }}
    >
      <h3 className="harness-template-picker-title" style={{ margin: 0 }}>
        Start a new harness from a template
      </h3>
      {TEMPLATES.map((template) => (
        <button
          key={template.name}
          type="button"
          className="harness-template-picker-button"
          disabled={readOnly}
          aria-label={template.label}
          aria-describedby={`${idPrefix}-${template.name}`}
          onClick={() => onPick(template.text)}
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-start',
            gap: 2,
            padding: '8px 12px',
            textAlign: 'left',
            color: 'var(--nim-text)',
            background: 'var(--nim-bg-secondary)',
            border: '1px solid var(--nim-border)',
            borderRadius: 6,
            cursor: readOnly ? 'not-allowed' : 'pointer',
            opacity: readOnly ? 0.6 : 1,
          }}
        >
          <span className="harness-template-picker-label" style={{ fontWeight: 600 }}>
            {template.label}
          </span>
          <span id={`${idPrefix}-${template.name}`} className="harness-template-picker-description" style={{ color: 'var(--nim-text-muted)' }}>
            {template.description}
          </span>
        </button>
      ))}
    </div>
  );
}
