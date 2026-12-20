import React from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { setViewModeAtom, viewModeAtom } from '../../store';
import { track } from '../../analytics/track';

export function SessionHistoryHeading() {
  const viewMode = useAtomValue(viewModeAtom);
  const active = viewMode === 'command-center';
  const setViewMode = useSetAtom(setViewModeAtom);
  return (
    <>
      <div className="session-history-command-center px-3 py-2 shrink-0 border-b border-nim">
        <button
          type="button"
          data-testid="session-command-center-button"
          aria-pressed={active}
          onClick={() => {
            const newMode = active ? 'list' : 'command-center';
            track('session_view_mode_switched', { fromMode: viewMode, toMode: newMode });
            setViewMode(newMode);
          }}
          className={`flex items-center justify-center w-full gap-1.5 px-2 py-1.5 text-xs font-semibold rounded border cursor-pointer transition-colors focus-visible:outline-2 focus-visible:outline-nim-primary ${
            active
              ? 'bg-nim-primary text-white border-nim-primary hover:bg-nim-primary-hover'
              : 'bg-nim-secondary text-nim border-nim hover:bg-nim-hover hover:border-nim-primary'
          }`}
        >
          <span aria-hidden="true" className="flex"><MaterialSymbol icon="dashboard" size={16} /></span>
          AI Command Center
        </button>
      </div>
      <div className="session-history-section-label px-3 py-1.5 text-[11px] font-semibold text-[var(--nim-text-faint)] uppercase tracking-wider border-b border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] shrink-0">Agent Sessions</div>
    </>
  );
}
