import { useEffect, useRef, useState } from 'react';
import { useStore } from 'jotai';
import { sessionListChangeAtom } from '../../store/atoms/sessionListChange';
import { readCommandCenter, type Project, type Snapshot } from './commandCenterSessions';

const BATCH_MS = 250;
const RECONCILE_MS = 30_000;

export function useLiveCommandCenter(projects: Project[]) {
  const store = useStore();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [loading, setLoading] = useState(true);
  const refresh = useRef<() => void>(() => {});

  useEffect(() => {
    if (!projects.length) return;
    const open = new Set(projects.map((project) => project.path));
    const pending = new Set<string>();
    let last: Snapshot | undefined;
    let disposed = false;
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reconcile: ReturnType<typeof setInterval> | undefined;

    // A fixed window bounds latency under continuous activity. Events received
    // during a read queue one follow-up instead of racing the previous response.
    function schedule() {
      if (disposed || reading || timer !== undefined || !pending.size || document.visibilityState === 'hidden')
        return;
      timer = setTimeout(() => {
        timer = undefined;
        void flush();
      }, BATCH_MS);
    }

    async function flush() {
      if (disposed || reading || !pending.size || document.visibilityState === 'hidden') return;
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
      if (document.visibilityState === 'hidden') return;
      queueAll();
      reconcile = setInterval(queueAll, RECONCILE_MS);
    }

    const unsubscribe = store.sub(sessionListChangeAtom, () => {
      const change = store.get(sessionListChangeAtom);
      if (!change || document.visibilityState === 'hidden') return;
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
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', queueAll);
    resume();
    if (document.visibilityState !== 'hidden') void flush();

    return () => {
      disposed = true;
      clearTimeout(timer);
      clearInterval(reconcile);
      unsubscribe();
      window.removeEventListener('focus', queueAll);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [projects, store]);

  return { snapshot, loading, refresh: () => refresh.current() };
}
