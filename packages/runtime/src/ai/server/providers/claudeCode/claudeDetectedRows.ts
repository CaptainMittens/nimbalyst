/**
 * Claude picker rows from the model list that Claude Code reports. This file
 * also holds the two lookups that use that list: the model id that an alias
 * such as `opus` points at now, and the name that the tool gave a model.
 *
 * Main-process code. It reads the detected list from the shared catalog, and the
 * catalog needs Node. So the files that the renderer also loads cannot import
 * this file. They take the two lookups through `setClaudeLabelLookup` and
 * `setDetectedClaudePinLookup`. This file registers both when it loads. Both
 * Claude providers load it, so session start and labels in the main process
 * follow the detected list.
 */
import {
  CLAUDE_CODE_VARIANTS_WITH_1M,
  baseContextWindowForVariant,
  normalizeClaudeCodeVariant,
  type ClaudeCodeVariant,
} from '../../../modelConstants';
import { getClaudeCodeFamilyPrefix, setClaudeLabelLookup } from '../../../modelLabels';
import { EFFORT_LEVELS, type EffortLevel } from '../../effortLevels';
import { getCatalogState } from '../../modelCatalog/detectedModelCatalog';
import type { DetectedModelRecord } from '../../modelCatalog/types';
import { setDetectedClaudePinLookup, type AIModel } from '../../types';

/**
 * The window to assume for a model that the variant tables do not list. 200k is
 * the cautious seed. The runtime corrects it from the usage that the SDK reports.
 */
const UNLISTED_CONTEXT_WINDOW = 200_000;

/** `claude-code:opus` gives `opus`. It gives null for an id that the variant tables do not list. */
function variantOf(rowId: string): ClaudeCodeVariant | null {
  return normalizeClaudeCodeVariant(rowId.slice(rowId.indexOf(':') + 1));
}

/** The levels from the tool that the app knows, in ascending order. `undefined` when there are none. */
export function effortLevelsOf(record: Pick<DetectedModelRecord, 'effortLevels'>): EffortLevel[] | undefined {
  const levels = EFFORT_LEVELS.map((entry) => entry.key).filter((key) => record.effortLevels?.includes(key));
  return levels.length > 0 ? levels : undefined;
}

/**
 * One picker row per detected model, named as the built-in rows are
 * (`Claude Agent · <name>`, `Claude Code CLI · <name>`). A built-in variant that
 * the list lacks gets no row. `opus` and `fable` also get a `-1m` row, which
 * copies the effort levels of its base row. The SDK list has no 1M row of its
 * own. A list that names one id twice gives one row, the first.
 */
export function buildClaudeDetectedRows(
  provider: 'claude-code' | 'claude-code-cli',
  records: DetectedModelRecord[]
): AIModel[] {
  const rows = new Map<string, AIModel>();
  const addRow = (row: AIModel) => {
    if (!rows.has(row.id)) rows.set(row.id, row);
  };

  for (const record of records) {
    const variant = variantOf(record.rowId);
    const name = `${getClaudeCodeFamilyPrefix(record.rowId)} · ${record.displayName}`;
    const effortLevels = effortLevelsOf(record);
    const makeRow = (id: string, rowName: string, contextWindow: number): AIModel => ({
      id,
      name: rowName,
      provider,
      maxTokens: 8192,
      contextWindow,
      ...(effortLevels ? { effortLevels: [...effortLevels] } : {}),
    });

    addRow(makeRow(record.rowId, name, variant ? baseContextWindowForVariant(variant) : UNLISTED_CONTEXT_WINDOW));
    if (variant && CLAUDE_CODE_VARIANTS_WITH_1M.includes(variant)) {
      addRow(makeRow(`${record.rowId}-1m`, `${name} (1M)`, 1_000_000));
    }
  }
  return [...rows.values()];
}

/** The detected record for a picker id, from the list of the provider that the id names. */
function detectedRecord(rowId: string): DetectedModelRecord | undefined {
  const colon = rowId.indexOf(':');
  if (colon === -1) return undefined;
  return getCatalogState(rowId.slice(0, colon)).models?.find((record) => record.rowId === rowId);
}

/**
 * The model id that Claude Code says a variant points at now (`opus` gives
 * `claude-opus-5-6`), or `undefined` when no list has that variant or the row
 * names no model. The SDK model of a session on an alias comes from here.
 */
export function getDetectedClaudePin(provider: string, variant: string): string | undefined {
  // An empty string is no pin.
  return detectedRecord(`${provider}:${variant}`)?.resolvedModel || undefined;
}

/**
 * The name that Claude Code gave a model. The label code asks for the id of the
 * variant row without a `-1m` suffix, such as `claude-code:opus`. The detector
 * gives a fixed full id such as `claude-opus-4-8` the row id of its variant
 * (`claude-code:opus-4-8`), so the name is keyed by row id and the two match.
 */
export function getDetectedClaudeName(modelId: string): string | undefined {
  return detectedRecord(modelId)?.displayName;
}

setClaudeLabelLookup(getDetectedClaudeName);
setDetectedClaudePinLookup(getDetectedClaudePin);
