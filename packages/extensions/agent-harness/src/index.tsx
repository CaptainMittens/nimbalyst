/**
 * Agent Harness extension: the entry point that the host loads.
 *
 * The extension has a custom editor for `.harness` files, one Agent Harness panel and 4
 * AI tools. The names in `manifest.json` point at the exports of this file. The rules of
 * a harness are not enforced yet: the editor and the panel write them, and the dry run
 * only shows which past calls a rule matches.
 */
import { HarnessEditor } from './HarnessEditor';
import { aiTools as harnessAITools } from './aiTools';
import { HarnessPanel } from './panel/HarnessPanel';
import { setFileService, type HarnessFileService } from './panel/fileService';

/**
 * Runs when the host loads the extension. It stores the host file service, so the
 * panel can read and write harness files. The editor and the panel start on their
 * first mount and hold their own state.
 *
 * Args:
 *     context::{ services?: { filesystem?: HarnessFileService } } | undefined
 *         The context from the host. `services.filesystem` is the file service. When it
 *         is missing, the panel finds no file service and shows a plain message.
 *
 * Returns:
 *     Promise<void>
 *         A promise that resolves at once.
 */
export async function activate(context?: { services?: { filesystem?: HarnessFileService } }): Promise<void> {
  setFileService(context?.services?.filesystem ?? null);
}

/**
 * Runs when the host unloads the extension. It clears the stored file service. The
 * extension holds no other resource outside its components.
 *
 * Returns:
 *     Promise<void>
 *         A promise that resolves at once.
 */
export async function deactivate(): Promise<void> {
  setFileService(null);
}

/**
 * The components that `manifest.json` names. `HarnessEditor` opens `*.harness` files.
 */
export const components = {
  HarnessEditor,
};

/**
 * The panels that `manifest.json` names. The key matches the panel `id`, so `harness`
 * is the one Agent Harness panel. It holds the file list, the Rules tab and the Dry run
 * tab, and the Dry run tab checks past sessions against a harness.
 */
export const panels = {
  harness: {
    component: HarnessPanel,
  },
};

/**
 * The 4 AI tools: `validate`, `list_templates`, `import_candidates` and
 * `add_imported_rules`. The host adds the prefix `agent-harness.` to each name.
 */
export const aiTools = harnessAITools;
