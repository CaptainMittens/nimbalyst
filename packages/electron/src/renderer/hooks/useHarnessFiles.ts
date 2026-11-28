/**
 * Shared list of harness files for one project.
 *
 * A harness file (a `.harness` file) holds the rules that limit what an agent
 * may do. The chat toolbar picker and the project Harness settings page both
 * list the same files, so they share this one hook.
 */

import { useCallback, useEffect, useState } from 'react';
import { isAbsolute } from 'pathe';
import { getRelativePath } from '../utils/pathUtils';

/** The ending that marks a harness file. */
export const HARNESS_EXTENSION = '.harness';

/** The shape of one hit from the file-name search that this hook reads. */
interface FileNameHit {
  path: string;
  type?: 'file' | 'directory';
}

/**
 * Gives the path of a file relative to a project folder, but only when the
 * file sits inside that folder. Works with `/` and `\` separators.
 *
 * @param workspacePath - The full path of the project folder.
 * @param path - The full path of a file.
 * @returns The path from the project folder to the file, or `null` when the
 *   file is outside the folder or is the folder itself.
 */
export function relativeInsideWorkspace(workspacePath: string, path: string): string | null {
  if (!workspacePath || !path) return null;
  const relative = getRelativePath(workspacePath, path);
  if (!relative || relative === '..' || relative.startsWith('../') || isAbsolute(relative)) {
    return null;
  }
  return relative;
}

/**
 * Turns a full file path into a shorter label. A file inside the project shows
 * its path from the project folder. A file outside the project keeps its full
 * path.
 *
 * @param path - The full path of a file.
 * @param workspacePath - The full path of the project folder.
 * @returns The label to show for the file.
 */
export function harnessFileLabel(path: string, workspacePath: string): string {
  return relativeInsideWorkspace(workspacePath, path) ?? path;
}

/**
 * Lists the `.harness` files in a project. It asks the file-name search once
 * when the project changes. The search gets a file mask, which filters before
 * the search keeps its 50 best hits, so other fuzzy matches cannot push a real
 * harness file out. The hook then drops folders and any name that does not end
 * in `.harness`.
 *
 * @param workspacePath - The full path of the project folder.
 * @returns `files`: the full paths, sorted, no repeats. `loaded`: true once the
 *   search has finished, whether it worked or not. `error`: the message when
 *   the search failed, otherwise `null`. `labelFor`: gives the short label of a
 *   path.
 */
export function useHarnessFiles(workspacePath: string): {
  files: string[];
  loaded: boolean;
  error: string | null;
  labelFor: (path: string) => string;
} {
  const [files, setFiles] = useState<string[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    setError(null);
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
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoaded(true);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [workspacePath]);

  const labelFor = useCallback(
    (path: string) => harnessFileLabel(path, workspacePath),
    [workspacePath],
  );

  return { files, loaded, error, labelFor };
}
