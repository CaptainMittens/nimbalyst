import React, { useEffect, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { handoffRevisionAtom, handoffRestoreErrorAtom } from './useRestoreHandoffs';
import { AUTOMATION_CHANNEL, type HandoffWatch, type HandoffResult } from '../../../shared/commandCenterHandoff';

import { LiveWorkflow } from './WorkflowRoute';
import type { BoardSession } from './commandCenterSessions';

function approvals(items: HandoffWatch[]) {
  return items.reduce((sum, item) => sum + (item.state === 'ready' ? item.readyIds?.length ?? 1 : 0), 0);
}

export function ScheduledHandoffs({
  onReady,
  records,
  inspect,
  expanded,
}: {
  onReady: (count: number) => void;
  records: Map<string, BoardSession>;
  inspect: (key: string, taskKey?: string) => void;
  expanded: boolean;
}) {
  const [revision, invalidate] = useAtom(handoffRevisionAtom);
  const restoreFailed = useAtomValue(handoffRestoreErrorAtom);
  const [items, setItems] = useState<HandoffWatch[]>([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    async function read() {
      clearTimeout(timer);
      if (reading || document.visibilityState === 'hidden') return;
      reading = true;
      let retry = true;
      try {
        const response = await window.electronAPI.invoke(AUTOMATION_CHANNEL, { action: 'list' });
        if (disposed) return;
        if (!Array.isArray(response?.items)) throw new Error('Missing handoff list');
        const next: HandoffWatch[] = response.items;
        setItems((previous) => (!previous.length && !next.length ? previous : next));
        onReady(approvals(next));
        setUnavailable(false);
        retry = next.some((item) => item.state !== 'queued' && item.state !== 'stopped');
      } catch {
        if (!disposed) setUnavailable(true);
      }
      reading = false;
      if (!disposed && retry) timer = setTimeout(read, 5000);
    }
    void read();
    document.addEventListener('visibilitychange', read);
    return () => {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', read);
    };
  }, [revision, onReady]);
  async function act(action: 'approve' | 'cancel', id: string, stepId?: string) {
    setBusy(id);
    setError('');
    try {
      const result: HandoffResult = await window.electronAPI.invoke(AUTOMATION_CHANNEL, {
        action,
        id,
        ...(stepId && { stepId }),
      });
      if (!result.success && !result.cancelled) setError(result.message);
    } catch {
      setError('Check the handoff status and receiving queue before retrying.');
    } finally {
      setBusy('');
      invalidate((n) => n + 1);
    }
  }
  if (!items.length && !error && !unavailable && !restoreFailed) return null;
  const ready = approvals(items);
  return (
    <section aria-label="Scheduled handoffs" className="cc-scheduled">
      <h2>Scheduled handoffs {ready > 0 && <small role="status">· {ready} awaiting approval</small>}</h2>
      {unavailable && <small role="status">Could not refresh scheduled handoffs. Retrying…</small>}
      {restoreFailed && <p role="alert">Some saved workflows could not be restored. Retrying automatically.</p>}
      {error && <p role="alert">{error}</p>}
      {items.map((item) => {
        const done = item.state === 'queued' || item.state === 'stopped';
        return (
          <article className="cc-schedule-item" key={item.id}>
            <div className="cc-line">
              <div>
                <strong>{item.layout ? 'Workflow · ' + item.titles?.[0] : item.task}</strong>
                {!item.layout && (
                  <>
                    {' '}
                    · {item.source} → {item.destination}
                  </>
                )}
                <small>
                  {item.workspacePath}
                  {!item.layout && (
                    <>
                      {' '}
                      · {item.mode === 'continue' ? 'Continue' : 'Review'} ·{' '}
                      {item.automatic ? 'Automatic' : 'Approval required'}
                    </>
                  )}
                  {item.persistent && ' · Saved on this device'}
                </small>
                <span role="status" className={item.state === 'stopped' ? 'cc-warning' : ''}>
                  {item.state === 'sending'
                    ? 'Confirming delivery…'
                    : item.state === 'stopped'
                    ? 'Stopped · ' + item.message
                    : item.message}
                </span>
              </div>
              {item.readyIds?.map((id) => (
                <button
                  className="cc-primary"
                  key={id}
                  disabled={!!busy || unavailable}
                  onClick={() => act('approve', item.id, id)}
                >
                  Review and approve ·{' '}
                  {item.titles?.[
                    item
                      .layout!.flat()
                      .flatMap((l) => l.tasks)
                      .indexOf(id)
                  ] ?? id}{' '}
                  ({id})
                </button>
              ))}
              {item.state === 'ready' && !item.layout && (
                <button
                  className="cc-primary"
                  disabled={!!busy || unavailable}
                  onClick={() => act('approve', item.id)}
                >
                  Review and approve
                </button>
              )}
              <button
                disabled={!!busy || item.state === 'sending' || unavailable}
                onClick={() => act('cancel', item.id)}
              >
                {done ? 'Dismiss receipt' : item.persistent ? 'Cancel workflow' : 'Cancel handoff'}
              </button>
            </div>
            {!!item.steps?.length && (
              <details key={String(expanded)} open={expanded} className="cc-live-route">
                <summary>
                  {item.layout
                    ? item.queuedIds?.length + ' of ' + item.total + ' handoffs queued'
                    : 'Handoff ' + item.position + ' of ' + item.total}
                </summary>
                <LiveWorkflow item={item} records={records} inspect={inspect} />
              </details>
            )}
          </article>
        );
      })}
    </section>
  );
}
