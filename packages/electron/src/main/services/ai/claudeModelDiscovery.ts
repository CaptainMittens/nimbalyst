import { homedir } from 'node:os';
import Anthropic from '@anthropic-ai/sdk';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { resolveClaudeCodeExecutablePath } from '@nimbalyst/runtime/electron/claudeCodeEnvironment';
import { CLAUDE_CODE_PINNED_SDK_MODELS, normalizeClaudeCodeVariant } from '@nimbalyst/runtime/ai/modelConstants';
import { toClaudeCustomModelSegment } from '@nimbalyst/runtime/ai/claudeCustomModels';
import { ModelIdentifier, type AIModel } from '@nimbalyst/runtime/ai/server/types';
import { buildLayeredClaudeCliEnvironment } from './claudeCliEnvironment';

const TIMEOUT_MS = 15_000;

/** Only the explicit Settings scan contacts Claude. API and Agent can be
 * signed into different accounts, so never copy results between them. */
export async function discoverClaudeModels(provider: 'claude' | 'claude-code', apiKey?: string): Promise<AIModel[]> {
  const models: AIModel[] = [];
  if (provider === 'claude') {
    if (!apiKey) throw new Error('Claude API key missing');
    const client = new Anthropic({ apiKey, maxRetries: 0, timeout: TIMEOUT_MS });
    // Iterating the SDK page follows its pagination cursor.
    for await (const row of client.models.list({}, { signal: AbortSignal.timeout(TIMEOUT_MS) })) {
      if (!row.id?.trim()) continue;
      models.push({
        provider, id: ModelIdentifier.create(provider, row.id).combined, name: row.display_name || row.id,
        contextWindow: row.max_input_tokens ?? undefined, maxTokens: row.max_tokens ?? undefined,
      });
    }
    if (!models.length) throw new Error('Claude API returned no models');
    return models;
  }

  const env = await buildLayeredClaudeCliEnvironment();
  const binary = resolveClaudeCodeExecutablePath({ pathValue: env.PATH, allowSystemFallback: false });
  if (!binary) throw new Error('Claude Agent runtime missing');
  const abortController = new AbortController();
  const session = query({
    prompt: '',
    options: {
      env, pathToClaudeCodeExecutable: binary, cwd: homedir(), abortController,
      persistSession: false, tools: [], strictMcpConfig: true, settingSources: [],
    },
  });
  const timer = setTimeout(() => abortController.abort(), TIMEOUT_MS);
  try {
    const rows = await session.supportedModels();
    if (!rows.length) throw new Error('Claude Agent returned no models');
    const pinned = new Set(Object.values(CLAUDE_CODE_PINNED_SDK_MODELS));
    for (const row of rows) {
      const value = row.value?.trim();
      if (!value || value === 'default') continue;
      // Built-in aliases are pinned. If an alias now resolves to a new
      // generation, make that explicit ID selectable without changing the pin.
      const variant = normalizeClaudeCodeVariant(value);
      const raw = variant ? row.resolvedModel : value;
      if (!raw || pinned.has(raw)) continue;
      models.push({
        provider,
        id: ModelIdentifier.create(provider, toClaudeCustomModelSegment(raw)).combined,
        name: 'Claude Agent · ' + (row.displayName || raw),
        effortLevels: row.supportedEffortLevels,
      });
    }
    return models;
  } finally {
    clearTimeout(timer);
    session.close();
  }
}
