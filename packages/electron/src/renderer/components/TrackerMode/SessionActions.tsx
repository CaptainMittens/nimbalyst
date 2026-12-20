import React, { useRef, useState } from 'react';
import {
  SESSION_CONTROL,
  type ControlAction,
  type ControlResult,
  type SessionControls,
} from '../../../shared/commandCenterControls';
import type { BoardSession } from './commandCenterSessions';

export function SessionActions({
  row,
  controls,
  refresh,
}: {
  row: BoardSession;
  controls: SessionControls;
  refresh: () => void;
}) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ControlResult>();
  const [draft, setDraft] = useState<{ turn: string; text: string }>();
  const { hostTurnId, queuePaused, canRedirect } = controls;
  const stale = draft && (draft.turn !== hostTurnId || !canRedirect);

  async function request(action: ControlAction) {
    if (pending.current || (action === 'redirect' && (stale || !draft?.text.trim()))) return;
    pending.current = true;
    setBusy(true);
    setResult(undefined);
    try {
      const response: ControlResult = await window.electronAPI.invoke(SESSION_CONTROL, {
        workspacePath: row.project.path,
        sessionId: row.meta.id,
        action,
        ...(action === 'stop' && { hostTurnId }),
        ...(action === 'redirect' && { hostTurnId: draft?.turn, message: draft?.text.trim() }),
      });
      if (!response?.message) throw new Error('No host response');
      setResult(response);
      if (response.success && (action === 'redirect' || action === 'stop')) setDraft(undefined);
    } catch {
      setResult({ success: false, message: 'Result unknown. Check the original session before trying again.' });
    } finally {
      pending.current = false;
      setBusy(false);
      refresh();
    }
  }

  return (
    <section className="cc-session-actions" aria-label="Session controls">
      <h3>Session controls</h3>
      <p>
        {queuePaused
          ? 'Pending prompts are held until you resume or restart the app.'
          : 'Pausing the queue lets current work finish. New queued prompts wait.'}
      </p>
      <div className="cc-line">
        <button disabled={busy} onClick={() => request(queuePaused ? 'resume' : 'pause')}>
          {queuePaused ? 'Resume queue' : 'Pause queue'}
        </button>
        {hostTurnId && canRedirect && !draft && (
          <button
            disabled={busy}
            onClick={() => {
              setDraft({ turn: hostTurnId, text: '' });
              setResult(undefined);
            }}
          >
            Redirect
          </button>
        )}
        {hostTurnId && (
          <button disabled={busy} className="cc-warning" onClick={() => request('stop')}>
            Stop session
          </button>
        )}
      </div>
      {draft && (
        <div className="cc-direction">
          <label>
            Direction for this turn
            <textarea
              autoFocus
              rows={3}
              disabled={busy}
              value={draft.text}
              onChange={(e) => setDraft({ ...draft, text: e.target.value })}
            />
          </label>
          {stale && (
            <p role="alert">This turn ended or changed. Copy your draft and open the session to continue.</p>
          )}
          <div className="cc-line">
            <button
              className="cc-primary"
              disabled={busy || stale || !draft.text.trim()}
              onClick={() => request('redirect')}
            >
              Review direction
            </button>
            <button disabled={busy} onClick={() => setDraft(undefined)}>
              Discard
            </button>
          </div>
        </div>
      )}
      {busy && <p role="status">Waiting for confirmation and host response…</p>}
      {result && <p role={result.success || result.cancelled ? 'status' : 'alert'}>{result.message}</p>}
    </section>
  );
}
