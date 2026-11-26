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

/**
 * Shows the editor for one harness file.
 *
 * The file text is the only state that the editor owns. Each screen is worked out from
 * that text, so the canvas, the panel and the warnings never disagree with the file.
 * `readOnly` follows `host.readOnly` and `host.onReadOnlyChanged` and nothing else.
 * The editor also remembers the last text that it sent to the host, so the echo of its
 * own save never overwrites newer text, and a save never leaves newer text unsaved.
 * A template pick keeps any comments that the file already holds.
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
  // The last text that the file holds on disk as far as the editor knows: the text of the
  // newest load, outside change or save. The hook cannot know it for a custom save, so the
  // editor keeps its own record. `null` means nothing loaded yet.
  const diskTextRef = useRef<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState(GLOBAL_ID);
  const [saveError, setSaveError] = useState<string | null>(null);

  const { markDirty, isLoading, error: loadError } = useEditorLifecycle<string>(host, {
    // A load, an outside change or the echo of our own save gives text. The echo has the
    // text that we sent, so the editor ignores it: it is older than the text on screen
    // when the user typed after the save. The hook clears the changed mark right after
    // this call, so when the screen holds newer text the editor marks it again in the next
    // microtask, which runs after that clear.
    applyContent: (raw) => {
      if (raw === diskTextRef.current) {
        queueMicrotask(() => {
          if (textRef.current !== diskTextRef.current) markDirty();
        });
        return;
      }
      diskTextRef.current = raw;
      textRef.current = raw;
      setText(raw);
    },
    getCurrentContent: () => textRef.current,
    // The save is custom, so a failed `saveContent` shows in the editor. The hook keeps
    // the file dirty when this function throws. The loop saves again when the user typed
    // while a save was open, so the hook never clears the mark over unsaved text.
    onSave: async () => {
      try {
        let sent: string;
        do {
          sent = textRef.current;
          diskTextRef.current = sent;
          await host.saveContent(sent);
        } while (textRef.current !== sent);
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
    body = <TemplatePicker readOnly={readOnly} onPick={(templateText) => commit(withTemplate(textRef.current, templateText))} />;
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
