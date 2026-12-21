import { atom } from 'jotai';

/**
 * Pickers re-read on a provider announcement from main or after an explicit
 * scan of all enabled providers (empty provider id).
 */
export const modelCatalogChangeAtom = atom<{ version: number; provider: string } | null>(null);

// The model cache is shared by the session tabs in the window.
export const modelDiscoveryPendingAtom = atom(false);
