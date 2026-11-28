/**
 * Project Settings > Harness: which harness file new agent sessions in this
 * project start with.
 *
 * A harness file (a `.harness` file) holds the rules that limit what an agent
 * may do. The choice is saved per project in the workspace state, under
 * `agentHarness.defaultPath`. An empty path means "None": new sessions start
 * with no harness. Running sessions are never changed by this page.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';

/** The ending that marks a harness file. */
const HARNESS_EXTENSION = '.harness';

/** The value of the "None" choice. It is also what the app saves for "None". */
const NONE_VALUE = '';

/** The shape of one hit from the file-name search that this page reads. */
interface FileNameHit {
  path: string;
  type?: 'file' | 'directory';
}

interface ProjectHarnessPanelProps {
  workspacePath: string;
  workspaceName: string;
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
 * The "Harness" page of the project settings. It lists the harness files in
 * the project, plus a "None" choice, and saves the person's pick as the
 * project's default harness.
 *
 * @param props.workspacePath - The full path of the project folder.
 * @param props.workspaceName - The name of the project, shown in the page text.
 * @returns The page content.
 */
export function ProjectHarnessPanel({ workspacePath, workspaceName }: ProjectHarnessPanelProps) {
  const [files, setFiles] = useState<string[]>([]);
  const [current, setCurrent] = useState<string>(NONE_VALUE);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Read the saved default and the list of harness files together, so the
  // select never shows a half-loaded state.
  useEffect(() => {
    let cancelled = false;
    Promise.all([
      window.electronAPI.invoke('workspace:get-state', workspacePath),
      // The file mask filters before the search keeps its 50 best hits, so a
      // real harness file cannot be pushed out by other fuzzy matches.
      window.electronAPI.invoke('search-workspace-file-names', workspacePath, HARNESS_EXTENSION, {
        fileMask: `*${HARNESS_EXTENSION}`,
      }),
    ])
      .then(([state, hits]) => {
        if (cancelled) return;
        const saved = state?.agentHarness?.defaultPath;
        setCurrent(typeof saved === 'string' ? saved : NONE_VALUE);
        const found = ((hits ?? []) as FileNameHit[])
          .filter((hit) => hit.type !== 'directory' && hit.path.endsWith(HARNESS_EXTENSION))
          .map((hit) => hit.path);
        setFiles([...new Set(found)].sort());
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [workspacePath]);

  // The saved default may sit outside the search results. Keep it in the list
  // so the select can still show it.
  const options = useMemo(
    () => (current !== NONE_VALUE && !files.includes(current) ? [...files, current].sort() : files),
    [files, current],
  );

  /**
   * Saves the picked file as the project's default harness. An empty value
   * saves "None". If the save fails, the page keeps the old choice and shows
   * the error.
   *
   * @param next - The path of the picked file, or an empty string for "None".
   */
  const choose = useCallback(
    async (next: string) => {
      setSaving(true);
      setError(null);
      try {
        await window.electronAPI.invoke('workspace:update-state', workspacePath, {
          agentHarness: { defaultPath: next },
        });
        setCurrent(next);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setSaving(false);
      }
    },
    [workspacePath],
  );

  return (
    <div className="project-harness-panel settings-panel-content flex flex-col p-6 gap-6" data-testid="project-harness-panel">
      <div className="settings-panel-header">
        <h2 className="m-0 mb-2 text-lg font-semibold text-[var(--nim-text)]">Harness</h2>
        <p className="m-0 text-[13px] text-[var(--nim-text-muted)] leading-normal">
          The harness file that new agent sessions in <strong className="text-[var(--nim-text)] font-medium">{workspaceName}</strong> start
          with. A harness file holds the rules that limit what an agent may do.
        </p>
      </div>

      <div className="project-harness-default flex flex-col gap-2">
        <label htmlFor="project-harness-select" className="text-sm font-medium text-[var(--nim-text)]">
          Default harness
        </label>
        <select
          id="project-harness-select"
          value={current}
          disabled={!loaded || saving}
          onChange={(e) => void choose(e.target.value)}
          className="block max-w-[480px] px-3 py-1.5 rounded border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] text-[var(--nim-text)]"
          data-testid="project-harness-select"
        >
          <option value={NONE_VALUE}>None</option>
          {options.map((path) => (
            <option key={path} value={path}>{toLabel(path, workspacePath)}</option>
          ))}
        </select>
        {loaded && files.length === 0 && (
          <p className="m-0 text-[12px] text-[var(--nim-text-muted)] select-text">
            No harness files found in this project. A harness file ends in {HARNESS_EXTENSION}.
          </p>
        )}
      </div>

      {error && <div className="text-[13px] text-[var(--nim-error)] select-text" role="alert">{error}</div>}

      <p className="m-0 text-[12px] text-[var(--nim-text-faint)] leading-normal">
        Running sessions keep the rules they started with. A change here applies to new sessions only.
      </p>
    </div>
  );
}
