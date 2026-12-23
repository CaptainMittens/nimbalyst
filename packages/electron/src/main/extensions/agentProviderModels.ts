import { z } from 'zod';
import type { AiAgentProviderModel } from '@nimbalyst/extension-sdk';
import {
  announceSourceReady,
  getCatalogState,
  registerDetectionSource,
  requestBackgroundCheck,
} from '@nimbalyst/runtime/ai/server/modelCatalog/detectedModelCatalog';
import { inRowIdOrder } from '@nimbalyst/runtime/ai/server/modelCatalog/recordOrder';
import type { DetectedModelRecord } from '@nimbalyst/runtime/ai/server/modelCatalog/types';
import type { ExtensionAgentBridge } from '@nimbalyst/runtime/ai/server/providers/ExtensionAgentProvider';
import { getAgentProviderRegistry, type AgentProviderEntry } from './AgentProviderRegistry';

/**
 * The models of an extension agent, for every place that reads them: the model
 * pickers, the model lookups and the phone catalog. Read them here and never from
 * `contribution.models`, so that all of them agree.
 *
 * - A `static` agent, an agent with no `modelDiscovery`, and an agent with a
 *   value that the app does not know: the manifest `models`.
 * - A `dynamic` agent lists its own models. The list that a check detected, else
 *   the manifest `models` when it has some, else one default row. The default row
 *   lets the user start the first session. A check cannot run before then,
 *   because a check never starts the extension.
 *
 * A read of a running `dynamic` agent also asks for a new check when its last
 * check is more than an hour old. The read does not wait for the check.
 */

/** A read of the models asks for a new check when the last check is older than this. */
const READ_CHECK_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * The id that the picker shows for a model of this provider: `<provider id>:<model id>`.
 * A session reads its provider from that prefix, and the catalog tags its rows by it.
 * An id that has the prefix already keeps it.
 */
function pickerId(providerId: string, modelId: string): string {
  const prefix = `${providerId}:`;
  return modelId.startsWith(prefix) ? modelId : prefix + modelId;
}

export function getAgentProviderModels(entry: AgentProviderEntry): AiAgentProviderModel[] {
  const manifestModels = entry.contribution.models ?? [];
  if (entry.contribution.modelDiscovery !== 'dynamic') return manifestModels;

  // The catalog skips this request while auto-check is off, and for an agent that has
  // no source yet. An agent that does not run has nothing to list, and a check never
  // starts it, so only an active agent asks.
  if (entry.status === 'active') requestBackgroundCheck(entry.contributionId, READ_CHECK_MAX_AGE_MS);

  const detected = getCatalogState(entry.contributionId).models;
  if (detected) return detected.map(({ rowId, displayName }) => ({ id: rowId, name: displayName }));
  if (manifestModels.length > 0) return manifestModels;

  const label = entry.contribution.displayName || entry.contributionId;
  return [{ id: pickerId(entry.contributionId, 'default'), name: `${label} (default)` }];
}

/**
 * What an extension answers to `listModels`. It comes from code that is not the app's, so the app
 * checks its shape. An id may be empty here: `detectModels` drops that row and keeps the others.
 */
const listedModels = z.array(z.object({ id: z.string(), name: z.string().min(1) }));

/** True when the id names a model. An id with nothing after the provider prefix does not. */
function namesAModel(providerId: string, id: string): boolean {
  const prefix = `${providerId}:`;
  return (id.startsWith(prefix) ? id.slice(prefix.length) : id).trim() !== '';
}

/** Which of two rows with one row id stays: the one with the lower name, then the lower listed id. */
function stays(row: DetectedModelRecord, other: DetectedModelRecord): boolean {
  return row.displayName !== other.displayName ? row.displayName < other.displayName : row.model < other.model;
}

async function detectModels(
  entry: AgentProviderEntry,
  bridge: Pick<ExtensionAgentBridge, 'listModels'>
): Promise<DetectedModelRecord[]> {
  if (!bridge.listModels) throw new Error('The app cannot ask this extension agent for its models');
  const reply = await bridge.listModels({
    extensionId: entry.extensionId,
    contributionId: entry.contributionId,
  });
  const listed = listedModels.safeParse(reply);
  if (!listed.success) throw new Error('The extension returned models in a format the app cannot read');
  // The picker keys its rows by the row id, so one row id is one row. Two listed ids can make one
  // row id (`alpha` and `acme-agent:alpha`). The row that stays follows a fixed rule, so the order
  // of the reply does not decide, and the next check finds no change.
  const rows = new Map<string, DetectedModelRecord>();
  for (const { id, name } of listed.data) {
    if (!namesAModel(entry.contributionId, id)) continue;
    const row = { rowId: pickerId(entry.contributionId, id), model: id, displayName: name };
    const same = rows.get(row.rowId);
    if (!same || stays(row, same)) rows.set(row.rowId, row);
  }
  // The catalog compares two lists in order. The extension may list the same models in another
  // order at the next check, and that must not read as a change.
  return inRowIdOrder([...rows.values()]);
}

/**
 * Make a `dynamic` agent a source of the model catalog, and start its first check.
 * The bridge calls this when the agent becomes active, so the module runs and the
 * user has approved it. The provider id is the contribution id, which is the id
 * that the registry and the pickers use for this agent.
 *
 * The check runs in the background and nothing waits for it. It goes through the
 * catalog's queue of background checks (age 0: a check at every activation). That
 * queue keeps the checks one after another and skips them while auto-check is off.
 * A click on "Check now" still checks.
 *
 * `bridge` is the bridge that asks the extension. It comes in as an argument so that
 * this file does not load the runtime provider, which the readers of the models do
 * not need. A bridge that cannot list models makes the check fail with a message.
 */
export function registerAgentProviderModelSource(
  entry: AgentProviderEntry,
  bridge: Pick<ExtensionAgentBridge, 'listModels'>
): void {
  const { extensionId, contributionId: providerId } = entry;
  registerDetectionSource(providerId, () => {
    // Read the registry again at each check: a rescan may have put a new version in its place.
    const current = getAgentProviderRegistry().get(extensionId, providerId) ?? entry;
    return {
      provider: providerId,
      // A saved list belongs to one version of one extension. The version is the `version`
      // field of the manifest that the registry holds.
      getCacheKey: () => `${extensionId}@${current.manifest.version}`,
      detect: () => detectModels(current, bridge),
    };
  });
  announceSourceReady(providerId);
  requestBackgroundCheck(providerId, 0);
}
