/**
 * The harness editor: the screen for one `.harness` file.
 *
 * The editor shows the not-enforced banner, then one of three things. An empty file
 * shows the template picker. A file with errors shows the error view. A good file shows
 * the canvas with the rule side panel. Every edit saves the new file text through the
 * host, and the file is never written in any other way.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import { useEditorLifecycle } from '@nimbalyst/extension-sdk';
import type { EditorHostProps } from '@nimbalyst/extension-sdk';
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
 * Makes the text of one warning. The `extends` warning gets the words of the design, and
 * every other warning keeps the message that `parseHarness` wrote.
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
  const isExtends = warning.path.length === 1 && warning.path[0] === 'extends';
  const message = isExtends ? 'extends is not checked yet' : warning.message;
  return warning.line === null ? message : `${message} (line ${warning.line})`;
}

/**
 * Shows the editor for one harness file.
 *
 * The file text is the only state that the editor owns. Each screen is worked out from
 * that text, so the canvas, the panel and the warnings never disagree with the file.
 * `readOnly` follows `host.readOnly` and `host.onReadOnlyChanged` and nothing else.
 *
 * Args:
 *     props::EditorHostProps
 *         `host` is the editor host. The editor loads the text from it, saves to it and
 *         listens to it for read only changes.
 *
 * Returns:
 *     JSX.Element
 *         The editor, with the class `harness-editor` on its root.
 */
export function HarnessEditor({ host }: EditorHostProps): JSX.Element {
  // Read only state follows the host. Every edit control reads this one flag.
  const [readOnly, setReadOnly] = useState<boolean>(host.readOnly ?? false);
  useEffect(() => {
    setReadOnly(host.readOnly ?? false);
    return host.onReadOnlyChanged?.((next) => setReadOnly(next));
  }, [host]);

  // The file text. The ref always holds the newest text, so a save never reads an old copy.
  const [text, setText] = useState('');
  const textRef = useRef('');
  const [selectedNodeId, setSelectedNodeId] = useState(GLOBAL_ID);
  const [saveError, setSaveError] = useState<string | null>(null);

  const { markDirty, isLoading, error: loadError } = useEditorLifecycle<string>(host, {
    // A load or an outside change gives new text. The echo of our own save has the same
    // text as the ref, so it changes nothing.
    applyContent: (raw) => {
      if (raw === textRef.current) return;
      textRef.current = raw;
      setText(raw);
    },
    getCurrentContent: () => textRef.current,
    // The save is custom, so a failed `saveContent` shows in the editor. The hook keeps
    // the file dirty when this function throws.
    onSave: async () => {
      try {
        await host.saveContent(textRef.current);
        setSaveError(null);
      } catch (failure) {
        setSaveError(failure instanceof Error ? failure.message : String(failure));
        throw failure;
      }
    },
  });

  /**
   * Takes new file text from an edit, marks the file as changed and leaves the save to
   * the host. A read only editor ignores the call.
   *
   * Args:
   *     next::string
   *         The full new text of the file.
   */
  const commit = useCallback(
    (next: string): void => {
      if (readOnly) return;
      textRef.current = next;
      setText(next);
      markDirty();
    },
    [readOnly, markDirty],
  );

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
    body = <TemplatePicker readOnly={readOnly} onPick={commit} />;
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
              onChange={(doc: Document) => commit(serializeHarness(doc))}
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
