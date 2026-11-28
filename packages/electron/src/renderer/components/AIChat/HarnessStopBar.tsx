import React, { useCallback, useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { harnessFileChangedCountAtom, sessionProcessingAtom } from '../../store/atoms/sessions';

/** What the main process reports about the harness of one session. */
interface HarnessStatus {
  layerCount: number;
  provider: string;
  stopped: { reason: string; at: number } | null;
}

/** The reason text sent when a person presses Stop. */
const USER_STOP_REASON = 'Stopped by the user';

/**
 * The bar above a harnessed session's transcript. It shows a Stop button while
 * the harness runs, so a person can halt the agent. After a harness (or the
 * person) stops the session, it shows the reason and a Resume button.
 * It shows nothing when the session has no harness.
 *
 * It asks the main process for the harness status when it first appears, after
 * each button press, when a harness file changes, and when the session starts
 * or ends a turn.
 *
 * @param props.sessionId The session this bar belongs to.
 * @returns The bar, or null when the session has no harness.
 */
export function HarnessStopBar({ sessionId }: { sessionId: string }): React.JSX.Element | null {
  const [status, setStatus] = useState<HarnessStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const processing = useAtomValue(sessionProcessingAtom(sessionId));
  const fileChangeCount = useAtomValue(harnessFileChangedCountAtom);

  /** Asks the main process for the current harness status and keeps the answer. */
  const loadStatus = useCallback(async (): Promise<void> => {
    try {
      const next: HarnessStatus | null = await window.electronAPI.invoke('ai:harness-status', sessionId);
      setStatus(next ?? null);
    } catch (error) {
      console.error('[HarnessStopBar] status failed', error);
    }
  }, [sessionId]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus, processing, fileChangeCount]);

  /** Runs one button action, then loads the status again. */
  const runAction = useCallback(
    async (channel: 'ai:harness-stop' | 'ai:harness-resume'): Promise<void> => {
      if (busy) return;
      setBusy(true);
      try {
        if (channel === 'ai:harness-stop') {
          await window.electronAPI.invoke(channel, sessionId, USER_STOP_REASON);
        } else {
          await window.electronAPI.invoke(channel, sessionId);
        }
      } catch (error) {
        console.error(`[HarnessStopBar] ${channel} failed`, error);
      } finally {
        setBusy(false);
      }
      await loadStatus();
    },
    [busy, sessionId, loadStatus],
  );

  if (!status || status.layerCount <= 0) return null;

  const buttonClass =
    'flex items-center gap-1 px-2.5 py-1 bg-transparent border border-nim-border rounded text-nim-text-muted text-[11px] font-medium cursor-pointer transition-all duration-200 hover:enabled:bg-nim-bg-secondary disabled:opacity-50 disabled:cursor-not-allowed';

  if (status.stopped) {
    return (
      <div
        className="harness-stop-bar flex items-center justify-between gap-3 px-3 py-2 bg-nim-bg-secondary border-b border-nim-border"
        data-testid="harness-stop-bar"
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <MaterialSymbol icon="gpp_maybe" size={16} className="text-nim-warning" />
          <span className="text-xs font-medium text-nim-warning truncate select-text">
            Session stopped. Reason: {status.stopped.reason}
          </span>
        </div>
        <button
          type="button"
          onClick={() => void runAction('ai:harness-resume')}
          disabled={busy}
          className={buttonClass}
          title="Let the session run again"
        >
          <MaterialSymbol icon="play_arrow" size={14} />
          Resume
        </button>
      </div>
    );
  }

  return (
    <div
      className="harness-stop-bar flex items-center justify-between gap-3 px-3 py-2 bg-nim-bg-secondary border-b border-nim-border"
      data-testid="harness-stop-bar"
    >
      <div className="flex items-center gap-2 min-w-0 flex-1">
        <MaterialSymbol icon="shield" size={16} className="text-nim-primary" />
        <span className="text-xs font-medium text-nim-text-muted truncate">A harness watches this session</span>
      </div>
      <button
        type="button"
        onClick={() => void runAction('ai:harness-stop')}
        disabled={busy}
        className={buttonClass}
        title="Stop the agent"
      >
        <MaterialSymbol icon="stop_circle" size={14} />
        Stop
      </button>
    </div>
  );
}
