/**
 * Display labels for model and provider ids: the long picker label, the short
 * badge label, and provider names.
 *
 * Table-driven (modelConstants.ts plus the Claude custom-model registry), so
 * the renderer and the main process share one implementation. The one hook is
 * `setClaudeLabelLookup`, where the main process can register detected names.
 * The main process uses it to send the phone ready-made labels in the synced
 * settings payload (`SyncedAvailableModel.shortName`, `modelLabels`), so the
 * mobile apps carry no model tables of their own.
 */

import {
  CLAUDE_MODELS,
  OPENAI_MODELS,
  CLAUDE_CODE_VARIANT_VERSIONS,
  CLAUDE_CODE_MODEL_LABELS,
  type ClaudeCodeVariant,
} from './modelConstants';
import { CLAUDE_CODE_VARIANTS, ModelIdentifier, isClaudeCodeFamily } from './server/types';
import { claudeCustomModelNameFromId, getClaudeCustomModelOption } from './claudeCustomModels';

export interface ModelInfo {
  providerId: string;
  providerName: string;
  modelName: string;
  shortModelName: string;
}

/**
 * Resolve the provider that owns a model id, falling back to Claude Code when the
 * id is absent or unparseable. Session-creation paths all need this before they can
 * pick a send route, and each hand-rolled copy is a chance for the fallback to drift.
 */
export function resolveProviderFromModel(modelId?: string | null): string {
  return (modelId ? ModelIdentifier.tryParse(modelId) : null)?.provider || 'claude-code';
}

/**
 * Extract Claude Code variant from a model ID using ModelIdentifier.
 * Returns the base variant (without suffix) or null if not a valid Claude Code model.
 */
export function extractClaudeCodeVariant(modelId?: string): ClaudeCodeVariant | null {
  if (!modelId) return null;

  // Try parsing with ModelIdentifier
  const parsed = ModelIdentifier.tryParse(modelId);
  if (parsed && isClaudeCodeFamily(parsed.provider)) {
    // Covers both `claude-code` (SDK) and `claude-code-cli` (subscription CLI):
    // they share the variant set. baseVariant strips suffixes like -1m.
    // Membership is checked against the shared CLAUDE_CODE_VARIANTS array, so a
    // pinned variant (opus-4-6, ...) is found. An id outside the array, such as a
    // full id that detection reported, gives null here. Its label then comes
    // from the detected name, or from the id itself (see getClaudeCodeModelShortLabel).
    const variant = parsed.baseVariant;
    if ((CLAUDE_CODE_VARIANTS as readonly string[]).includes(variant)) {
      return variant as ClaudeCodeVariant;
    }
  }

  // Legacy case: bare 'claude-code' without variant defaults to sonnet
  if (modelId.toLowerCase() === 'claude-code') {
    return 'sonnet';
  }

  return null;
}

function formatVariantLabel(variant: ClaudeCodeVariant): string {
  return CLAUDE_CODE_MODEL_LABELS[variant] ?? variant.charAt(0).toUpperCase() + variant.slice(1);
}

/**
 * Family prefix shown before the variant in the long label. The SDK provider
 * stays "Claude Agent"; the genuine subscription CLI gets its own name so the
 * two providers are distinguishable in the picker.
 */
export function getClaudeCodeFamilyPrefix(modelId?: string): string {
  const parsed = modelId ? ModelIdentifier.tryParse(modelId) : null;
  return parsed?.provider === 'claude-code-cli' ? 'Claude Code CLI' : 'Claude Agent';
}

/** Label from Claude settings `modelPicker` for a custom gateway model id. */
function customClaudeModelLabel(modelId?: string): string | null {
  const name = claudeCustomModelNameFromId(modelId);
  return name ? getClaudeCustomModelOption(name)?.label ?? name : null;
}

/**
 * A label made from a Claude model id alone: `claude-mythos-5-2` gives
 * "Mythos 5.2" and `claude-haiku-4-5-20251001` gives "Haiku 4.5". It drops a
 * `provider:` prefix, a `-1m` or `-200k` suffix, a trailing 8-digit date and
 * `claude-`, capitalizes each word, and joins two number parts with a dot.
 * This is the iOS `genericLabel` rule (`ModelLabel.swift`), so the phone and the
 * desktop name an unlisted model the same way.
 */
export function labelFromClaudeModelId(model: string): string {
  const id = model
    .slice(model.indexOf(':') + 1)
    .toLowerCase()
    .replace(/-(?:1m|200k)$/, '')
    .replace(/-\d{8}$/, '')
    .replace(/^claude-/, '');
  const words: string[] = [];
  let previousWasNumber = false;
  for (const token of id.split('-')) {
    if (!token) continue;
    const isNumber = /^\d+$/.test(token);
    if (isNumber && previousWasNumber) {
      words[words.length - 1] += `.${token}`;
      previousWasNumber = false;
      continue;
    }
    words.push(/^\d/.test(token) ? token : token.charAt(0).toUpperCase() + token.slice(1));
    previousWasNumber = isNumber;
  }
  return words.join(' ');
}

let claudeLabelLookup: ((modelId: string) => string | undefined) | undefined;

/**
 * Set where detected display names come from, or pass `undefined` to clear it.
 * The lookup gets the model id without a `-1m` suffix, such as
 * `claude-code:claude-mythos-5-2`. Only the main process sets one; the renderer
 * never does, so there a detected full id gets its label from `labelFromClaudeModelId`.
 */
export function setClaudeLabelLookup(lookup: ((modelId: string) => string | undefined) | undefined): void {
  claudeLabelLookup = lookup;
}

export function getClaudeCodeModelLabel(modelId?: string): string {
  return `${getClaudeCodeFamilyPrefix(modelId)} · ${getClaudeCodeModelShortLabel(modelId)}`;
}

/**
 * The model's name, from the first source that has one: the `modelPicker` label
 * of a custom gateway model, the detected display name, the variant tables, then
 * a name made from the id. An id that no table lists is never named after Sonnet.
 */
export function getClaudeCodeModelShortLabel(modelId?: string): string {
  const custom = customClaudeModelLabel(modelId);
  if (custom) return custom;
  const parsed = modelId ? ModelIdentifier.tryParse(modelId) : null;
  const suffix = parsed?.isExtendedContext ? ' (1M)' : '';
  const detected = parsed && isClaudeCodeFamily(parsed.provider)
    ? claudeLabelLookup?.(`${parsed.provider}:${parsed.baseVariant}`)
    : undefined;
  if (detected) return `${detected}${suffix}`;
  const variant = extractClaudeCodeVariant(modelId);
  if (variant) return `${formatVariantLabel(variant)} ${CLAUDE_CODE_VARIANT_VERSIONS[variant]}${suffix}`;
  return `${labelFromClaudeModelId(parsed?.baseVariant ?? modelId ?? '')}${suffix}`;
}

/**
 * Parse and format model information for display
 */
export function parseModelInfo(modelId?: string): ModelInfo | null {
  if (!modelId) return null;

  // Try parsing with ModelIdentifier
  const parsed = ModelIdentifier.tryParse(modelId);
  if (parsed) {
    // Special case for Claude Code family (SDK + subscription CLI)
    if (isClaudeCodeFamily(parsed.provider)) {
      const modelName = getClaudeCodeModelShortLabel(modelId);
      return {
        providerId: parsed.provider,
        providerName: getProviderDisplayName(parsed.provider),
        modelName,
        shortModelName: modelName
      };
    }

    // Get provider display name
    const providerName = getProviderDisplayName(parsed.provider);

    // Get model display names
    const modelName = getModelDisplayName(parsed.provider, parsed.model);
    const shortModelName = getModelShortName(parsed.provider, parsed.model);

    return {
      providerId: parsed.provider,
      providerName,
      modelName,
      shortModelName
    };
  }

  // Fallback for legacy/non-standard formats
  // Try to parse as provider:model format manually
  if (modelId.includes(':')) {
    const [provider, ...modelParts] = modelId.split(':');
    const model = modelParts.join(':');
    const providerName = getProviderDisplayName(provider);
    const modelName = getModelDisplayName(provider, model);
    const shortModelName = getModelShortName(provider, model);

    return {
      providerId: provider,
      providerName,
      modelName,
      shortModelName
    };
  }

  // If no colon, treat the whole string as a provider name (fallback display)
  return {
    providerId: modelId,
    providerName: getProviderDisplayName(modelId),
    modelName: modelId,
    shortModelName: modelId
  };
}

/**
 * Get provider display name
 */
export function getProviderDisplayName(provider: string): string {
  switch (provider) {
    case 'claude': return 'Claude';
    case 'claude-code': return 'Claude Agent';
    case 'claude-code-cli': return 'Claude Code CLI';
    case 'openai': return 'OpenAI';
    case 'openai-codex': return 'OpenAI Codex';
    case 'openai-codex-acp': return 'OpenAI Codex (ACP)';
    case 'opencode': return 'OpenCode';
    case 'lmstudio': return 'LMStudio';
    case 'copilot-cli': return 'GitHub Copilot';
    case 'grok-build': return 'Grok Build';
    case 'cursor-agent': return 'Cursor Agent';
    case 'antigravity-gemini-agent': return 'Gemini';
    default: return provider;
  }
}

/**
 * Get provider short label for dropdowns
 */
export function getProviderLabel(provider: string): string {
  switch (provider) {
    case 'claude': return 'Chat';
    case 'claude-code': return 'CODE';
    case 'claude-code-cli': return 'CLI';
    case 'openai': return 'GPT';
    case 'lmstudio': return 'LOCAL';
    default: return provider.toUpperCase();
  }
}

/**
 * Get model display name based on provider knowledge
 */
export function getModelDisplayName(provider: string, modelId: string): string {
  if (provider === 'claude') {
    const model = CLAUDE_MODELS.find(m => m.id === modelId);
    if (model) return model.displayName;
    // Unknown model: the same rule as every other Claude label
    return labelFromClaudeModelId(modelId);
  }
  
  if (provider === 'openai') {
    const model = OPENAI_MODELS.find(m => m.id === modelId);
    if (model) return model.displayName;
    // Fallback
    return modelId.toUpperCase().replace(/-/g, ' ');
  }

  if (provider === 'lmstudio') {
    // Format local model names
    return modelId
      .replace(/-GGUF$/i, '')
      .replace(/-Q[0-9]_K_[A-Z]/i, '')
      .replace(/[-_]/g, ' ')
      .replace(/\b\w/g, l => l.toUpperCase());
  }

  return modelId;
}

/**
 * Get short model name for compact displays
 */
export function getModelShortName(provider: string, modelId: string): string {
  if (provider === 'claude') {
    const model = CLAUDE_MODELS.find(m => m.id === modelId);
    if (model) return model.shortName;
    // Unknown model: the same rule as every other Claude label
    return labelFromClaudeModelId(modelId);
  }
  
  if (provider === 'openai') {
    const model = OPENAI_MODELS.find(m => m.id === modelId);
    if (model) return model.shortName;
    return modelId;
  }

  if (provider === 'lmstudio') {
    // Truncate long local model names
    const clean = modelId.replace(/-GGUF$/i, '').replace(/-Q[0-9]_K_[A-Z]/i, '');
    if (clean.length > 15) return clean.substring(0, 12) + '...';
    return clean;
  }

  // Default truncation for unknown providers
  if (modelId.length > 15) return modelId.substring(0, 12) + '...';
  return modelId;
}
