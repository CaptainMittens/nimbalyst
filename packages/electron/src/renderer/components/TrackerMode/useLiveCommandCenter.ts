import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { useStore } from 'jotai';
import { sessionListChangeAtom } from '../../store/atoms/sessionListChange';
import { readCommandCenter, type Project, type Snapshot } from './commandCenterSessions';

const BATCH_MS = 250;
const RECONCILE_MS = 30_000;

// Agent mode stays mounted (hidden by CSS) while the user works in another app
// mode. The host sets this to false then, so the hook stops reading sessions.
export const CommandCenterActiveContext = createContext(true);

export function useLiveCommandCenter(projects: Project[]) {
  const store = useStore();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [loading, setLoading] = useState(true);
  const refresh = useRef<() => void>(() => {});
  const active = useContext(CommandCenterActiveContext);
  const activeRef = useRef(active);
  activeRef.current = active;
  const resumeRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!projects.length) return;
    const open = new Set(projects.map((project) => project.path));
    const pending = new Set<string>();
    let last: Snapshot | undefined;
    let disposed = false;
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reconcile: ReturnType<typeof setInterval> | undefined;

    const paused = () => document.visibilityState === 'hidden' || !activeRef.current;

    // A fixed window bounds latency under continuous activity. Events received
    // during a read queue one follow-up instead of racing the previous response.
    function schedule() {
      if (disposed || reading || timer !== undefined || !pending.size || paused())
        return;
      timer = setTimeout(() => {
        timer = undefined;
        void flush();
      }, BATCH_MS);
    }

    async function flush() {
      if (disposed || reading || !pending.size || paused()) return;
      clearTimeout(timer);
      timer = undefined;
      reading = true;
      const changed = projects.filter((p) => pending.has(p.path));
      pending.clear();
      const next = await readCommandCenter(changed, last);
      if (disposed) return;
      last = next;
      reading = false;
      setSnapshot(next);
      setLoading(false);
      schedule();
    }

    function queueAll() {
      open.forEach((path) => pending.add(path));
      schedule();
    }

    function resume() {
      clearInterval(reconcile);
      clearTimeout(timer);
      timer = undefined;
      if (paused()) return;
      queueAll();
      reconcile = setInterval(queueAll, RECONCILE_MS);
    }

    const unsubscribe = store.sub(sessionListChangeAtom, () => {
      const change = store.get(sessionListChangeAtom);
      if (!change || paused()) return;
      if (change.workspacePath && open.has(change.workspacePath)) {
        pending.add(change.workspacePath);
      } else {
        // Worktree events may carry a child path. Match the session against
        // known rows instead of opening that path as another project.
        const matches = last?.rows.filter((row) => row.meta.id === change.sessionId);
        if (matches?.length) matches.forEach((row) => pending.add(row.project.path));
        else if (!change.workspacePath) queueAll();
      }
      schedule();
    });

    refresh.current = () => {
      setLoading(true);
      open.forEach((path) => pending.add(path));
      void flush();
    };
    resumeRef.current = resume;
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', queueAll);
    resume();
    if (!paused()) void flush();

    return () => {
      disposed = true;
      clearTimeout(timer);
      clearInterval(reconcile);
      unsubscribe();
      window.removeEventListener('focus', queueAll);
      document.removeEventListener('visibilitychange', resume);
      // A later mode switch must not restart the timer of a closed read loop.
      resumeRef.current = () => {};
    };
  }, [projects, store]);

  // Leaving or returning to Agent mode stops or restarts the reads without
  // rebuilding the snapshot the board already holds.
  const wasActive = useRef(active);
  useEffect(() => {
    if (wasActive.current === active) return;
    wasActive.current = active;
    resumeRef.current();
  }, [active]);

  return { snapshot, loading, refresh: () => refresh.current() };
}
