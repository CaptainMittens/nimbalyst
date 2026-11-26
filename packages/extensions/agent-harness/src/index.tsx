/**
 * Agent Harness extension: the entry point that the host loads.
 *
 * The extension has a custom editor for `.harness` files, a dry run panel and 4 AI
 * tools. The names in `manifest.json` point at the exports of this file. The rules of
 * a harness are not enforced yet: the editor writes them and the dry run only shows
 * which past calls a rule matches.
 */
import { HarnessEditor } from './HarnessEditor';
import { aiTools as harnessAITools } from './aiTools';
import { DryRunPanel } from './panel/DryRunPanel';

/**
 * Runs when the host loads the extension. It does nothing, because the editor and
 * the panel start on their first mount.
 *
 * Returns:
 *     Promise<void>
 *         A promise that resolves at once.
 */
export async function activate(): Promise<void> {
  // No-op. The editor and the panel hold their own state.
}

/**
 * Runs when the host unloads the extension. It does nothing, because the extension
 * holds no resource outside its components.
 *
 * Returns:
 *     Promise<void>
 *         A promise that resolves at once.
 */
export async function deactivate(): Promise<void> {
  // No-op.
}

/**
 * The components that `manifest.json` names. `HarnessEditor` opens `*.harness` files.
 */
export const components = {
  HarnessEditor,
};

/**
 * The panels that `manifest.json` names. The key matches the panel `id`, so `dry-run`
 * is the panel that checks past sessions against a harness.
 */
export const panels = {
  'dry-run': {
    component: DryRunPanel,
  },
};

/**
 * The 4 AI tools: `validate`, `list_templates`, `import_candidates` and
 * `add_imported_rules`. The host adds the prefix `agent-harness.` to each name.
 */
export const aiTools = harnessAITools;
