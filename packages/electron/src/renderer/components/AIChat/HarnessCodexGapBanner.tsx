import React, { useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { harnessFileChangedCountAtom } from '../../store/atoms/sessions';

/** The only provider this banner is about. */
const CODEX_PROVIDER = 'openai-codex';

/**
 * A notice above a harnessed Codex session. On Codex 0.171 and 0.172, if the
 * Codex hook program crashes, Codex lets the tool call run anyway. The harness
 * cannot stop such a call, so the banner tells the person.
 *
 * It asks the main process for the harness status when it first appears and
 * again each time a harness file changes. It asks only for a Codex session.
 * It shows nothing for any other provider, and nothing when the session has
 * no harness layer.
 *
 * @param props.sessionId The session this banner belongs to.
 * @param props.provider The provider id of that session, for example `openai-codex`.
 * @returns The banner, or null when it does not apply.
 */
export function HarnessCodexGapBanner({
  sessionId,
  provider,
}: {
  sessionId: string;
  provider: string;
}): React.JSX.Element | null {
  const [layerCount, setLayerCount] = useState(0);
  const fileChangeCount = useAtomValue(harnessFileChangedCountAtom);
  const isCodex = provider === CODEX_PROVIDER;

  useEffect(() => {
    if (!isCodex) return;
    // A late answer from an older request must not replace a newer one.
    let cancelled = false;
    window.electronAPI
      .invoke('ai:harness-status', sessionId)
      .then((next: { layerCount: number } | null) => {
        if (!cancelled) setLayerCount(next?.layerCount ?? 0);
      })
      .catch((error: unknown) => {
        console.error('[HarnessCodexGapBanner] status failed', error);
      });
    return () => {
      cancelled = true;
    };
  }, [isCodex, sessionId, fileChangeCount]);

  if (!isCodex || layerCount <= 0) return null;

  return (
    <div
      className="harness-codex-gap-banner flex items-center gap-2 px-3 py-2 border-b border-nim-border bg-nim-bg-secondary"
      data-testid="harness-codex-gap-banner"
    >
      <MaterialSymbol icon="warning" size={16} className="text-nim-warning shrink-0" />
      <span className="text-xs text-nim-warning leading-snug select-text">
        A crash of the Codex hook lets the call run (Codex 0.171-0.172).
      </span>
    </div>
  );
}
