import { atom } from 'jotai';

/**
 * Pickers re-read on a provider announcement from main or after an explicit
 * scan of all enabled providers (empty provider id).
 */
export const modelCatalogChangeAtom = atom<{ version: number; provider: string } | null>(null);

// The model cache is shared by the session tabs in the window.
export const modelDiscoveryPendingAtom = atom(false);

/**
 * Bumped when main announces that a model source changed its status: a check
 * started or ended, or a New tag cleared. Status readers re-read when it
 * changes. The model lists stay as they are. Written only by
 * `store/listeners/modelCatalogListeners.ts`.
 */
export const modelSourceStatusChangeAtom = atom<{ version: number; provider: string } | null>(null);

/**
 * The new models that the user dismissed with "Got it", by provider id. It lasts
 * until the app restarts, so leaving a settings page and coming back keeps the
 * banner away. A model that is new later is not in the list, so it brings the
 * banner back.
 */
export const dismissedNewModelsAtom = atom<Record<string, readonly string[]>>({});
