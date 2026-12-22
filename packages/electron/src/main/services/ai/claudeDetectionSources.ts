import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { registerDetectionSource } from '@nimbalyst/runtime/ai/server/modelCatalog/detectedModelCatalog';
import { ModelDetectionError, type DetectionSource } from '@nimbalyst/runtime/ai/server/modelCatalog/types';
import { createClaudeDetectionSource } from '@nimbalyst/runtime/ai/server/providers/claudeCode/claudeModelDetector';
import { resolveClaudeAgentCliPath } from '@nimbalyst/runtime/ai/server/providers/claudeCode/cliPathResolver';
import { buildLayeredClaudeCliEnvironment } from './claudeCliEnvironment';
import { resolveClaudeExecutablePath } from './claudeExecutableResolver';

/**
 * How the model check of each Claude provider runs. The check must run what a
 * session runs: the same binary, the same login or key, the same environment.
 * Each source is built again at every check, so it reads the settings as they
 * are at that time.
 */

type ClaudeSourceId = 'claude-code' | 'claude-code-cli';

const CLAUDE_PROVIDERS: readonly ClaudeSourceId[] = ['claude-code', 'claude-code-cli'];

export interface ClaudeDetectionDeps {
  /** The key that a session of this provider sends, or undefined when it sends none. */
  getApiKey(provider: string): string | undefined;
  getAuthMethod(provider: string): 'login' | 'api-key';
  /** The "Custom Claude executable path" setting, or undefined when it is empty. */
  getCliPathSetting(provider: string): string | undefined;
}

export function registerClaudeDetectionSources(deps: ClaudeDetectionDeps): void {
  for (const provider of CLAUDE_PROVIDERS) {
    registerDetectionSource(provider, () => buildSource(provider, deps));
  }
}

async function buildSource(provider: ClaudeSourceId, deps: ClaudeDetectionDeps): Promise<DetectionSource> {
  const authMethod = deps.getAuthMethod(provider);
  // The layers of a turn, with the API keys taken out. The environment goes to
  // the detector as it is: it adds no base URL, and the cache key of the saved
  // list reads the one that the user set.
  const env = { ...(await buildLayeredClaudeCliEnvironment()) };
  if (authMethod === 'api-key') {
    // The one key a session sends. A key never comes from the process environment.
    const apiKey = deps.getApiKey(provider);
    if (apiKey) env.ANTHROPIC_API_KEY = apiKey;
  }
  const cliPath = await resolveCliPath(provider, deps.getCliPathSetting(provider)?.trim(), env.PATH);
  return createClaudeDetectionSource({ provider, cliPath, env, authMethod });
}

async function resolveCliPath(
  provider: ClaudeSourceId,
  customPath: string | undefined,
  enhancedPath: string | undefined
): Promise<string> {
  if (provider === 'claude-code') {
    // As a session does: the path that the user set, else the runtime that ships with the app.
    // A missing runtime throws. The catalog records that as a failed check.
    return customPath || (await resolveClaudeAgentCliPath(enhancedPath));
  }
  // The terminal provider runs the user's own `claude`, found as its sessions find it.
  const cliPath = resolveClaudeExecutablePath({ customPath, homedir: homedir(), pathExists: existsSync, enhancedPath });
  // The resolver gives the bare command name when it finds no file.
  if (cliPath === 'claude') {
    throw new ModelDetectionError('check-failed', 'The claude command was not found. Install Claude Code, or set its path in Settings.');
  }
  return cliPath;
}
