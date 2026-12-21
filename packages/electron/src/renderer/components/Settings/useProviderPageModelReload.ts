import { useEffect, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { modelCatalogChangeAtom } from '../../store/atoms/modelCatalogAtoms';

/**
 * The providers whose model lists a settings page shows. The Claude Agent page
 * also lists the models of the Claude Code CLI provider.
 */
export function providerIdsOnPage(category: string): string[] {
  return category === 'claude-code' ? ['claude-code', 'claude-code-cli'] : [category];
}

/**
 * Wrap a reload so that one runs at a time. A request that comes while a reload
 * runs does not start another at once. It marks that one more reload must follow,
 * and any number of such requests share that one rerun. The returned promise
 * settles when the running reload and its rerun are done.
 *
 * Each reload reads `ai:getAllModels`, which clears the cache of every provider,
 * so a reload per event would re-check every provider once per event.
 */
export function createCoalescedReload(load: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  let rerun = false;

  async function loop(): Promise<void> {
    try {
      do {
        rerun = false;
        await load();
      } while (rerun);
    } finally {
      running = null;
    }
  }

  return () => {
    if (running) {
      rerun = true;
      return running;
    }
    running = loop();
    return running;
  };
}

/**
 * While a provider page is open, read the model lists again when main announces
 * a catalog change for a provider that the page shows. The announcement that is
 * already there when the page opens does not count. The page loads its own lists.
 */
export function useProviderPageModelReload(category: string, reload: () => Promise<void>): void {
  const change = useAtomValue(modelCatalogChangeAtom);
  const seenChange = useRef(change);
  const latestReload = useRef(reload);
  latestReload.current = reload;
  const [coalescedReload] = useState(() =>
    createCoalescedReload(async () => {
      try {
        await latestReload.current();
      } catch (error) {
        console.error('Failed to reload the model lists:', error);
      }
    }),
  );

  useEffect(() => {
    if (change === seenChange.current) return;
    seenChange.current = change;
    if (!change || !providerIdsOnPage(category).includes(change.provider)) return;
    void coalescedReload();
  }, [change, category, coalescedReload]);
}
