import { useEffect, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { modelCatalogChangeAtom } from '../../store/atoms/modelCatalogAtoms';
import { fetchProviderModels, type FetchProviderModelsOptions } from './providerModelFetch';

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
 * Each reload reads every provider's list from main, so a reload per event in a
 * burst would read the same lists again and again.
 */
export function createCoalescedReload(load: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  let rerun = false;

  async function loop(): Promise<void> {
    // `load` may throw before it returns a promise. This wrapper turns that into a
    // rejection, which `await` delivers one tick later. Without it, `finally` would
    // clear `running` before `running = loop()` stores this loop, and every later
    // call would return the failed promise for good. The first `load()` still runs
    // at once, in the call that starts the loop.
    const attempt = async (): Promise<void> => load();
    try {
      do {
        rerun = false;
        await attempt();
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
 *
 * The read takes what main's caches hold and clears nothing (`fresh: false`), so a
 * change never makes every provider ask its tool again. It sets no loading flag,
 * so the list on screen stays while it runs.
 *
 * The hook returns its reload. Other code on the page can call it too, such as
 * after a "Check for models" click. That call shares the one-at-a-time line with
 * the announcements. Its promise settles once the lists have reached the page,
 * and it never rejects.
 */
export function useProviderPageModelReload<M>(
  category: string,
  sinks: Pick<FetchProviderModelsOptions<M>, 'setLoading' | 'setAvailableModels'>,
): () => Promise<void> {
  const change = useAtomValue(modelCatalogChangeAtom);
  const seenChange = useRef(change);
  const latest = useRef({ category, sinks });
  latest.current = { category, sinks };
  const [coalescedReload] = useState(() =>
    createCoalescedReload(() =>
      fetchProviderModels<M>(latest.current.category, {
        ...latest.current.sinks,
        background: true,
        getAllModels: () => window.electronAPI.aiGetAllModels({ fresh: false }),
      }),
    ),
  );

  useEffect(() => {
    if (change === seenChange.current) return;
    seenChange.current = change;
    if (!change || !providerIdsOnPage(category).includes(change.provider)) return;
    void coalescedReload();
  }, [change, category, coalescedReload]);

  return coalescedReload;
}
