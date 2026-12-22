import { useCallback, useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import type { ModelSourceStatus } from '@nimbalyst/runtime/ai/server/modelCatalog/types';
import { modelCatalogChangeAtom, modelSourceStatusChangeAtom } from '../store/atoms/modelCatalogAtoms';
import { createRequestSequence } from '../store/listeners/requestSequence';

export interface ModelSourceStatuses {
  /** What each model source last reported, by provider id. Empty until the first read ends. */
  statuses: Record<string, ModelSourceStatus>;
  /** True once the first read has ended, whether it worked or not. */
  loaded: boolean;
  /** Read the statuses again. It resolves when the new statuses are in place. */
  reload(): Promise<void>;
}

const READ_KEY = 'model-source-statuses';

/**
 * The status of every model source, for the settings pages. It reads once when
 * the component mounts, and again each time main announces a catalog change or a
 * status change. Main sends those announcements to the central listener
 * (`store/listeners/modelCatalogListeners.ts`), which bumps the two atoms that
 * this hook reads.
 *
 * A source that has no registered check and no saved list has no status. The
 * reader treats that as the built-in list.
 */
export function useModelSourceStatuses(): ModelSourceStatuses {
  const [statuses, setStatuses] = useState<Record<string, ModelSourceStatus>>({});
  const [loaded, setLoaded] = useState(false);
  const [sequence] = useState(createRequestSequence);
  const catalogChange = useAtomValue(modelCatalogChangeAtom);
  const statusChange = useAtomValue(modelSourceStatusChangeAtom);

  const reload = useCallback(async () => {
    // A slow read must not overwrite the result of a read that started after it.
    const token = sequence.next(READ_KEY);
    try {
      const reply = (await window.electronAPI.invoke('ai:getModelSourceStatuses')) as
        | { success?: boolean; statuses?: ModelSourceStatus[] }
        | undefined;
      if (!sequence.isLatest(READ_KEY, token)) return;
      if (reply?.success && Array.isArray(reply.statuses)) {
        setStatuses(Object.fromEntries(reply.statuses.map((status) => [status.provider, status])));
      }
    } catch (error) {
      console.error('Failed to read the model source statuses:', error);
    } finally {
      if (sequence.isLatest(READ_KEY, token)) setLoaded(true);
    }
  }, [sequence]);

  useEffect(() => {
    void reload();
  }, [reload, catalogChange, statusChange]);

  // A read that ends after the component is gone must not set state.
  useEffect(() => () => sequence.bump(READ_KEY), [sequence]);

  return { statuses, loaded, reload };
}
