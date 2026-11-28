/**
 * Chat toolbar picker: which harness file the next new session starts with.
 *
 * A harness file (a `.harness` file) holds the rules that limit what an agent
 * may do. The choice goes into `harnessLayerPathAtom`. The chat sidebar reads
 * that atom when it creates a session, so the choice applies to the next
 * session the sidebar creates. It does not change the session on screen.
 */

import { useEffect, useMemo, useState } from 'react';
import { useAtom } from 'jotai';
import { harnessLayerPathAtom } from '../../store/atoms/harnessLayer';

/** The ending that marks a harness file. */
const HARNESS_EXTENSION = '.harness';

/** The value of the "No harness" choice. */
const NONE_VALUE = '';

/** The shape of one hit from the file-name search that this picker reads. */
interface FileNameHit {
  path: string;
  type?: 'file' | 'directory';
}

interface HarnessLayerPickerProps {
  workspacePath: string;
}

/**
 * Turns a full file path into a shorter label by removing the project folder
 * from the front. The folder is removed only when the next character is a
 * path separator, so `/w2/a.harness` stays whole under the project `/w`.
 *
 * @param path - The full path of a file.
 * @param workspacePath - The full path of the project folder.
 * @returns The path without the project folder at the start.
 */
function toLabel(path: string, workspacePath: string): string {
  const root = workspacePath.replace(/[\\/]+$/, '');
  if (!root || !path.startsWith(root)) return path;
  const next = path.charAt(root.length);
  if (next !== '/' && next !== '\\') return path;
  return path.slice(root.length + 1) || path;
}

/**
 * The harness picker for the chat toolbar. It lists the harness files in the
 * project, plus a "No harness" choice, and stores the pick in
 * `harnessLayerPathAtom`.
 *
 * @param props.workspacePath - The full path of the project folder.
 * @returns A small labelled drop-down list.
 */
export function HarnessLayerPicker({ workspacePath }: HarnessLayerPickerProps) {
  const [chosen, setChosen] = useAtom(harnessLayerPathAtom);
  const [files, setFiles] = useState<string[]>([]);

  // One request when the picker appears or the project changes. The list is
  // built the same way as on the project Harness settings page.
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const hits = await window.electronAPI.invoke(
          'search-workspace-file-names',
          workspacePath,
          HARNESS_EXTENSION,
          { fileMask: `*${HARNESS_EXTENSION}` },
        );
        if (cancelled) return;
        const found = ((hits ?? []) as FileNameHit[])
          .filter((hit) => hit.type !== 'directory' && hit.path.endsWith(HARNESS_EXTENSION))
          .map((hit) => hit.path);
        setFiles([...new Set(found)].sort());
      } catch (error) {
        // A failed search leaves the list empty. The picker still offers "No harness".
        console.warn('[HarnessLayerPicker] Could not list harness files:', error);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [workspacePath]);

  // The chosen file may sit outside the search results. Keep it in the list so
  // the select can still show it.
  const options = useMemo(
    () => (chosen && !files.includes(chosen) ? [...files, chosen].sort() : files),
    [files, chosen],
  );

  return (
    <span
      className="harness-layer-picker inline-flex items-center"
      data-testid="harness-layer-picker"
    >
      <select
        value={chosen ?? NONE_VALUE}
        onChange={(event) => setChosen(event.target.value || null)}
        title="Harness for the next new session"
        aria-label="Harness for the next new session"
        className="harness-layer-picker-select max-w-[160px] truncate px-1.5 py-0.5 text-[12px] rounded border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] text-[var(--nim-text-muted)]"
      >
        <option value={NONE_VALUE}>No harness</option>
        {options.map((path) => (
          <option key={path} value={path}>{toLabel(path, workspacePath)}</option>
        ))}
      </select>
    </span>
  );
}
