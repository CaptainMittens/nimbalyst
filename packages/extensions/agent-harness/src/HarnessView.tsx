/**
 * The harness view: the screen for the text of one `.harness` file.
 *
 * The editor tab (`HarnessEditor`) and the Agent Harness panel (`HarnessPanel`) both show
 * this view, so the two never disagree about how a harness looks. The view shows the
 * not-enforced banner, then one of five things. A file that is still loading shows a
 * loading line. A file that cannot be read shows its error. An empty file shows the
 * template picker. A file with errors shows the error view. A good file shows the canvas
 * with the rule side panel.
 *
 * The view owns no file. The caller owns the text, reads it and saves it. The view only
 * shows the text and hands each edit back as new full file text through `onChange`.
 */
import { useMemo, useState } from 'react';
import type { JSX } from 'react';
import type { Document } from 'yaml';
import { buildGraph } from './canvas/buildGraph';
import { HarnessCanvas } from './canvas/HarnessCanvas';
import { RulePanel } from './canvas/RulePanel';
import { ErrorView } from './ErrorView';
import { parseHarness, serializeHarness } from './schema';
import type { Issue } from './schema';
import { TemplatePicker } from './TemplatePicker';

/** The banner text, exactly as the design (D8) writes it. */
const BANNER = 'Not enforced yet — this harness is a draft until enforcement ships.';

/** The id of the box that is chosen when a file opens, so the panel shows before any click. */
const GLOBAL_ID = 'global-rules';

/**
 * Makes the text of one warning: the message that `parseHarness` wrote, with the line
 * number added when the warning has one.
 *
 * Args:
 *     warning::Issue
 *         One warning from `parseHarness`.
 *
 * Returns:
 *     string
 *         The message with its line number, for example `Unknown key "colour" (line 12)`.
 */
function warningText(warning: Issue): string {
  return warning.line === null ? warning.message : `${warning.message} (line ${warning.line})`;
}

/**
 * Puts a template under the text that the file already holds. A blank file gets the
 * template alone. A file with comments keeps them above the template, so a pick never
 * throws the comments away.
 *
 * Args:
 *     current::string
 *         The text of the file now.
 *     templateText::string
 *         The full text of the template that the user picked.
 *
 * Returns:
 *     string
 *         The new text of the file.
 */
function withTemplate(current: string, templateText: string): string {
  return current.trim() === '' ? templateText : `${current.trimEnd()}\n\n${templateText}`;
}

/** What the harness view needs from its caller. */
export interface HarnessViewProps {
  /** The full text of the file now. The view works out every screen from this text. */
  text: string;
  /** True when no edit control may change the file. */
  readOnly: boolean;
  /** True while the caller still loads the file. */
  isLoading: boolean;
  /** The error from loading the file, or null when the load worked. */
  loadError: Error | null;
  /** The message of the last failed save, or null when the last save worked. */
  saveError: string | null;
  /** Called with the full new text of the file after every edit. */
  onChange: (next: string) => void;
}

/**
 * Shows one harness file: banner, save error, and the loading, error, template or
 * canvas screen.
 *
 * The selected box on the canvas is the only state that the view owns. A box can vanish
 * when the file changes, and the side panel then falls back to the global box. Each other
 * screen is worked out from `text`, so the canvas, the panel and the warnings never
 * disagree with the file. A template pick keeps any comments that the file already holds.
 *
 * Args:
 *     props::HarnessViewProps
 *         The text, the read only flag, the load and save state and the edit callback.
 *
 * Returns:
 *     JSX.Element
 *         The view, with the class `harness-editor` on its root.
 */
export function HarnessView(props: HarnessViewProps): JSX.Element {
  const { text, readOnly, isLoading, loadError, saveError, onChange } = props;
  const [selectedNodeId, setSelectedNodeId] = useState(GLOBAL_ID);

  const parsed = useMemo(() => parseHarness(text), [text]);
  const harness = parsed.harness;
  const graph = useMemo(() => (harness === null ? null : buildGraph(harness)), [harness]);
  // A box can vanish when the file changes. The panel then falls back to the global box.
  const nodeId = graph?.nodes.some((node) => node.id === selectedNodeId) ? selectedNodeId : GLOBAL_ID;

  let body: JSX.Element;
  if (isLoading) {
    body = <div className="harness-editor-loading">Loading the harness...</div>;
  } else if (loadError !== null) {
    body = (
      <div className="harness-editor-load-error select-text" role="alert" style={{ padding: 16, color: 'var(--nim-error)' }}>
        Could not open the file: {loadError.message}
      </div>
    );
  } else if (parsed.errors.length > 0) {
    body = <ErrorView errors={parsed.errors} />;
  } else if (harness === null || graph === null) {
    body = <TemplatePicker readOnly={readOnly} onPick={(templateText) => onChange(withTemplate(text, templateText))} />;
  } else {
    body = (
      <>
        {parsed.warnings.length > 0 && (
          <div className="harness-editor-warnings select-text" style={{ padding: '4px 12px', color: 'var(--nim-warning)' }}>
            {parsed.warnings.map((warning, index) => (
              <div key={`${index}:${warning.path.join('.')}`} className="harness-editor-warning">
                {warningText(warning)}
              </div>
            ))}
          </div>
        )}
        <div className="harness-editor-body" style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <div className="harness-editor-canvas" style={{ flex: 1, minWidth: 0 }}>
            <HarnessCanvas graph={graph} selectedNodeId={nodeId} onSelect={setSelectedNodeId} />
          </div>
          <div
            className="harness-editor-panel"
            style={{ width: 340, overflowY: 'auto', borderLeft: '1px solid var(--nim-border)' }}
          >
            <RulePanel
              doc={parsed.doc}
              harness={harness}
              nodeId={nodeId}
              readOnly={readOnly}
              onChange={(doc: Document) => onChange(serializeHarness(doc))}
            />
          </div>
        </div>
      </>
    );
  }

  return (
    <div
      className="harness-editor"
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        height: '100%',
        color: 'var(--nim-text)',
        background: 'var(--nim-bg)',
      }}
    >
      <div
        className="harness-editor-banner select-text"
        role="note"
        style={{
          padding: '6px 12px',
          background: 'var(--nim-bg-secondary)',
          borderBottom: '1px solid var(--nim-border)',
          color: 'var(--nim-text-muted)',
        }}
      >
        {BANNER}
      </div>
      {saveError !== null && (
        <div
          className="harness-editor-save-error select-text"
          role="alert"
          style={{ padding: '6px 12px', color: 'var(--nim-error)' }}
        >
          Could not save the file: {saveError}
        </div>
      )}
      {body}
    </div>
  );
}
