import { BrowserWindow } from 'electron';
import { ModelRegistry } from '@nimbalyst/runtime/ai/server/ModelRegistry';
import { OpenAICodexACPProvider } from '@nimbalyst/runtime/ai/server/providers/OpenAICodexACPProvider';
import { getSettingsService } from '../SettingsService';

/**
 * Model-menu discovery (#1895).
 *
 * When a provider's catalog changes outside a read (for example a Codex ACP
 * session reported its models), main tells every window so a mounted or open
 * model menu re-reads.
 */

export const MODEL_CATALOG_CHANGED_CHANNEL = 'ai:model-catalog-changed';

/** The status of a model source changed. The menus keep their model lists. */
export const MODEL_SOURCE_STATUS_CHANGED_CHANNEL = 'ai:model-source-status-changed';

let broadcastInstalled = false;

function sendToOpenWindows(channel: string, provider: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, { provider });
  }
}

/**
 * Tell every open window that a source's status changed: a check started or
 * ended, or a New tag cleared. This only sends. It never clears the model cache,
 * because a cleared cache makes the menus read again, a read can start a check,
 * and a check changes the status.
 */
export function broadcastModelSourceStatusChanged(provider: string): void {
  sendToOpenWindows(MODEL_SOURCE_STATUS_CHANGED_CHANNEL, provider);
}

/**
 * The setting that can change what the codex-acp adapter reports: the
 * credential ModelRegistry hands it (the OpenAI key). The provider's own
 * settings key is deliberately not here. It is written for display choices
 * such as hiding a model, and the settings service notifies on every write
 * whether or not the value changed, so listening to it threw away the
 * account's reported models for changes that cannot affect them.
 */
const CODEX_ACP_CATALOG_SETTINGS = new Set(['ai.apiKey.openai']);

/**
 * Forward ModelRegistry catalog changes to every open window, and drop the
 * Codex ACP adapter's reported list when the credential that can change it is written
 * (the menu falls back to the built-in list until the next session reports).
 * Idempotent.
 */
export function installModelCatalogBroadcast(): void {
  if (broadcastInstalled) return;
  broadcastInstalled = true;
  getSettingsService().subscribe((key) => {
    if (!CODEX_ACP_CATALOG_SETTINGS.has(key)) return;
    if (OpenAICodexACPProvider.resetReportedModels()) ModelRegistry.notifyCatalogChanged('openai-codex-acp');
  });
  ModelRegistry.onCatalogChanged((provider) => sendToOpenWindows(MODEL_CATALOG_CHANGED_CHANNEL, provider));
}
