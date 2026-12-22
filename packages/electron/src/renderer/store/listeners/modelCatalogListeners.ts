/**
 * Central listener for main's two model announcements: a provider's model
 * catalog changed (#1895), and a model source changed its status. Components
 * never subscribe to IPC directly; they read modelCatalogChangeAtom and
 * modelSourceStatusChangeAtom.
 */
import { store } from '../index';
import { modelCatalogChangeAtom, modelSourceStatusChangeAtom } from '../atoms/modelCatalogAtoms';

function bumpOnAnnouncement(target: typeof modelCatalogChangeAtom) {
  return (payload: { provider?: unknown } | null) => {
    const provider = typeof payload?.provider === 'string' ? payload.provider : '';
    store.set(target, (prev) => ({ version: (prev?.version ?? 0) + 1, provider }));
  };
}

export function initModelCatalogListeners(): () => void {
  const stopCatalog = window.electronAPI.on('ai:model-catalog-changed', bumpOnAnnouncement(modelCatalogChangeAtom));
  const stopStatus = window.electronAPI.on(
    'ai:model-source-status-changed',
    bumpOnAnnouncement(modelSourceStatusChangeAtom),
  );
  return () => {
    stopCatalog();
    stopStatus();
  };
}
