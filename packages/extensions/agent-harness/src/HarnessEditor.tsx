/**
 * The harness editor: the screen for one `.harness` file in an editor tab.
 *
 * The editor owns the file text and the saving. It shows the file through `HarnessView`,
 * the same view that the Agent Harness panel uses. The view shows the not-enforced
 * banner, then one of three things. An empty file shows the template picker. A file with
 * errors shows the error view. A good file shows the canvas with the rule side panel.
 * Every edit saves the new file text through the host, and the file is never written in
 * any other way.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import { useEditorLifecycle } from '@nimbalyst/extension-sdk';
import type { EditorHostProps } from '@nimbalyst/extension-sdk';
import { HarnessView } from './HarnessView';

/**
 * Shows the editor for one harness file.
 *
 * The file text is the only state that the editor owns. Each screen is worked out from
 * that text, so the canvas, the panel and the warnings never disagree with the file.
 * `readOnly` follows `host.readOnly` and `host.onReadOnlyChanged` and nothing else.
 * The save function returns the text that it sent, and the lifecycle hook records that
 * text. So the echo of the editor's own save never overwrites newer text, an outside
 * change back to an older text is still shown, and a save never leaves newer text unsaved.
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
  const [saveError, setSaveError] = useState<string | null>(null);

  const { markDirty, isLoading, error: loadError } = useEditorLifecycle<string>(host, {
    // A load or an outside change gives text. The hook drops the echo of our own save
    // before this call, because `onSave` below returns the text that it sent. So the editor
    // only sees text that differs from its last save, and it takes that text as is. The
    // editor needs no record of the saved text of its own.
    applyContent: (raw) => {
      textRef.current = raw;
      setText(raw);
    },
    getCurrentContent: () => textRef.current,
    // The save is custom, so a failed `saveContent` shows in the editor. The hook keeps
    // the file dirty when this function throws. The loop saves again when the user typed
    // while a save was open, so the hook never clears the mark over unsaved text. The
    // function returns the last text that it sent, so the hook records it as the saved
    // text. Without that, an outside change back to the first text would look like an echo
    // and the hook would drop it.
    onSave: async () => {
      try {
        let sent: string;
        do {
          sent = textRef.current;
          await host.saveContent(sent);
        } while (textRef.current !== sent);
        setSaveError(null);
        return sent;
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

  return (
    <HarnessView
      text={text}
      readOnly={readOnly}
      isLoading={isLoading}
      loadError={loadError}
      saveError={saveError}
      onChange={commit}
    />
  );
}
