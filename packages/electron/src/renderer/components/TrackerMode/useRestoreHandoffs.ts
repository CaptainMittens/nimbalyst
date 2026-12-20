import { useEffect } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import { openProjectsAtom, multiProjectModeAtom } from '../../store/atoms/openProjects';
import { stytchAuthAtom } from '../../store/atoms/stytchAuth';
import { AUTOMATION_CHANNEL } from '../../../shared/commandCenterHandoff';

export const handoffRevisionAtom = atom(0);
export const handoffRestoreErrorAtom = atom(false);

// Run from the desktop workspace, even when the Command Center is closed.
// The host owns authorization and binds each saved workflow to a single sender.
export function useRestoreHandoffs(active: string | null) {
  const projects = useAtomValue(openProjectsAtom);
  const multi = useAtomValue(multiProjectModeAtom);
  const auth = useAtomValue(stytchAuthAtom);
  const owner = auth?.isAuthenticated ? auth.user?.user_id : auth === null ? undefined : null;
  const invalidate = useSetAtom(handoffRevisionAtom);
  const setError = useSetAtom(handoffRestoreErrorAtom);
  useEffect(() => {
    if (owner === undefined) return;
    const paths = new Set(multi ? projects.map((project) => project.path) : []);
    if (active) paths.add(active);
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    async function load() {
      if (reading) return;
      clearTimeout(retry);
      reading = true;
      const result = await Promise.allSettled(
        Array.from(paths, async (workspacePath) =>
          window.electronAPI.invoke(AUTOMATION_CHANNEL, { action: 'restore', workspacePath }),
        ),
      );
      reading = false;
      if (disposed) return;
      const failed = result.some((r) => r.status === 'rejected' || !r.value?.success);
      setError(failed);
      invalidate((n) => n + 1);
      // Rail registration can finish after the first renderer paint.
      if (failed) retry = setTimeout(load, 15000);
    }
    void load();
    window.addEventListener('focus', load);
    return () => {
      disposed = true;
      clearTimeout(retry);
      window.removeEventListener('focus', load);
    };
  }, [active, projects, multi, owner, invalidate, setError]);
}
