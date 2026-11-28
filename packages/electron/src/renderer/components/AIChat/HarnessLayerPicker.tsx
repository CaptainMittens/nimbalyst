/**
 * Chat toolbar picker: which harness file the next new session starts with.
 *
 * A harness file (a `.harness` file) holds the rules that limit what an agent
 * may do. The choice goes into `harnessLayerPathAtom`. The chat sidebar reads
 * that atom when it creates a session, so the choice applies to the next
 * session the sidebar creates. It does not change the session on screen.
 */

import { useEffect, useMemo } from 'react';
import { useAtom } from 'jotai';
import { harnessLayerPathAtom } from '../../store/atoms/harnessLayer';
import { useHarnessFiles } from '../../hooks/useHarnessFiles';

/** The value of the "No harness" choice. */
const NONE_VALUE = '';

interface HarnessLayerPickerProps {
  workspacePath: string;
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
  const { files, error, labelFor } = useHarnessFiles(workspacePath);

  // A failed search leaves the list empty. The picker still offers "No harness".
  useEffect(() => {
    if (error) console.warn('[HarnessLayerPicker] Could not list harness files:', error);
  }, [error]);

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
          <option key={path} value={path}>{labelFor(path)}</option>
        ))}
      </select>
    </span>
  );
}
