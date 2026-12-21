import { atom } from 'jotai';

/**
 * Bumped when main announces that a provider's model catalog changed outside
 * a read (for example a Codex ACP session reported its models). Model pickers re-read when it changes (#1895). Written only by
 * `store/listeners/modelCatalogListeners.ts`.
 */
export const modelCatalogChangeAtom = atom<{ version: number; provider: string } | null>(null);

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
