/**
 * Asks Claude Code which models it offers. It starts a query that sends no
 * prompt, so it spends no tokens, and reads the model list that Claude Code
 * reports when it starts. It runs the same binary, with the same login or key
 * and the same environment, that sessions use.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelInfo, Query } from '@anthropic-ai/claude-agent-sdk';
import { ModelIdentifier } from '../../ModelIdentifier';
import { ModelDetectionError, type DetectedModelRecord, type DetectionSource } from '../../modelCatalog/types';
import { startIdleClaudeQuery } from './idleClaudeQuery';
import { createPersistentPromptStream } from './sdkOptionsBuilder';

const DEFAULT_TIMEOUT_MS = 20_000;

export interface ClaudeDetectorOptions {
  provider: 'claude-code' | 'claude-code-cli';
  /** The binary that sessions use. */
  cliPath: string;
  /** The session environment, with the key included for `api-key`. */
  env: Record<string, string | undefined>;
  authMethod: 'login' | 'api-key';
  /** One limit for the whole check, start-up and model list together. Default 20 000. */
  timeoutMs?: number;
}

/**
 * The picker id for a model that Claude Code reports, or null when the row
 * does not belong in the picker. `ModelIdentifier` owns the id rules: an alias
 * or variant keeps its id (`opus` gives `claude-code:opus`), a pinned full id
 * becomes its variant (`claude-opus-4-8` gives `claude-code:opus-4-8`), and any
 * other full id stays as it is (`claude-code:claude-mythos-5-2`).
 */
export function claudeRowIdFor(provider: ClaudeDetectorOptions['provider'], value: string): string | null {
  // Nimbalyst has its own default-model setting, so the `default` row stays out.
  if (value === 'default') return null;
  // A value that `ModelIdentifier` rejects (such as `opus[1m]`) cannot be a picker id.
  return ModelIdentifier.tryParse(`${provider}:${value}`)?.combined ?? null;
}

/** The values that Claude Code itself reads as "on" in a flag such as `CLAUDE_CODE_USE_BEDROCK`. */
const CLAUDE_FLAG_ON = /^(?:1|true|yes|on)$/i;

/** The flags that make Claude Code ask another service than the Anthropic API, and the name of each service in the key. */
const CLAUDE_SERVICE_FLAGS: readonly (readonly [flag: string, name: string])[] = [
  ['CLAUDE_CODE_USE_BEDROCK', 'bedrock'],
  ['CLAUDE_CODE_USE_VERTEX', 'vertex'],
  ['CLAUDE_CODE_USE_FOUNDRY', 'foundry'],
  ['CLAUDE_CODE_USE_ANTHROPIC_AWS', 'anthropic-aws'],
  ['CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'anthropic-google-cloud'],
  ['CLAUDE_CODE_USE_MANTLE', 'mantle'],
];

function gatewayHost(baseUrl: string): string {
  try { return new URL(baseUrl).host; }
  catch { return ''; }
}

/**
 * Names who serves the models, so a saved list from one backend is not served for another.
 * Claude Code decides which service wins when more than one flag is on, so the name holds
 * all of them.
 */
function envProviderOf(env: ClaudeDetectorOptions['env']): string {
  const services = CLAUDE_SERVICE_FLAGS.filter(([flag]) => CLAUDE_FLAG_ON.test(env[flag] ?? '')).map(([, name]) => name);
  if (services.length > 0) return services.join('+');
  // Only the host: the path and the login details of the URL stay out of the key.
  return env.ANTHROPIC_BASE_URL ? `gateway:${gatewayHost(env.ANTHROPIC_BASE_URL)}` : 'first-party';
}

/**
 * Names the install and login that a check reads. The Claude Code version stays
 * out of it, because reading the version needs a process start. The check at
 * app start refreshes the list after an update anyway. The key never goes in.
 */
export function claudeCacheKey({ cliPath, authMethod, env }: ClaudeDetectorOptions): string {
  return [cliPath, authMethod, envProviderOf(env)].join('|');
}

/** The messages that Claude Code gives when the user has to sign in. Other errors stay check failures. */
const SIGN_IN_ERROR = /\b(?:not logged in|please run \/login|invalid api key|authentication_error|oauth token has expired|not authenticated)\b/i;

function toDetectionError(error: unknown): ModelDetectionError {
  if (error instanceof ModelDetectionError) return error;
  const text = error instanceof Error ? error.message : String(error);
  return new ModelDetectionError(SIGN_IN_ERROR.test(text) ? 'needs-sign-in' : 'check-failed', text);
}

/**
 * Claude Code answers start-up even when nobody is signed in: it then lists only
 * the aliases and reports `tokenSource: 'none'`, with no error. That means "sign
 * in" only for the user's own login on the first-party API, and only when the
 * account holds no credential at all. An API key in the environment gives
 * `tokenSource: 'none'` as well, but it adds `apiKeySource`. An auth token sets
 * `tokenSource` to its variable name. Bedrock and Vertex have no sign-in to ask
 * for. An older Claude Code may send no account, and then the list is read as
 * usual.
 *
 * The SDK answers `supportedModels()` from the same start-up reply, so it
 * returns at once after the first call.
 */
async function readModels(sdk: Query, authMethod: ClaudeDetectorOptions['authMethod']): Promise<ModelInfo[]> {
  const account = (await sdk.initializationResult())?.account;
  if (authMethod === 'login' && account?.apiProvider === 'firstParty' && account.tokenSource === 'none' && !account.apiKeySource) {
    throw new ModelDetectionError('needs-sign-in', 'Claude Code is not signed in');
  }
  return sdk.supportedModels();
}

async function askClaudeForModels({ cliPath, env, authMethod, timeoutMs = DEFAULT_TIMEOUT_MS }: ClaudeDetectorOptions, cwd: string): Promise<ModelInfo[]> {
  const { iterable, controller } = createPersistentPromptStream();
  const idle = startIdleClaudeQuery({
    // No settings and no extra MCP servers: the list must not depend on the user's projects.
    options: { pathToClaudeCodeExecutable: cliPath, env, cwd, settingSources: [], strictMcpConfig: true },
    promptInput: iterable,
    promptController: controller,
    closeReason: 'model-detection-close',
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new ModelDetectionError('check-failed', `Claude Code did not answer within ${Math.round(timeoutMs / 1000)} seconds`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([readModels(idle.sdk, authMethod), timeout]);
  } finally {
    clearTimeout(timer);
    await idle.close();
  }
}

/**
 * A field that the SDK row does not carry stays out of the record, so no key
 * holds `undefined`. `resolvedModel` marks an alias row. A full-id row reports
 * its own id there, and that says nothing, so it stays out too.
 */
function recordFor(provider: ClaudeDetectorOptions['provider'], row: ModelInfo): DetectedModelRecord | null {
  const rowId = claudeRowIdFor(provider, row.value);
  if (!rowId) return null;
  return {
    rowId,
    model: row.value,
    displayName: row.displayName,
    ...(row.description !== undefined ? { description: row.description } : {}),
    ...(row.resolvedModel !== undefined && row.resolvedModel !== row.value ? { resolvedModel: row.resolvedModel } : {}),
    ...(row.supportedEffortLevels !== undefined ? { effortLevels: row.supportedEffortLevels } : {}),
  };
}

async function detectClaudeModels(options: ClaudeDetectorOptions): Promise<DetectedModelRecord[]> {
  // An empty folder as the working folder, so Claude Code finds no project files.
  const folder = await mkdtemp(join(tmpdir(), 'nimbalyst-claude-models-'));
  try {
    const rows = await askClaudeForModels(options, folder);
    return rows.flatMap(row => recordFor(options.provider, row) ?? []);
  } catch (error) {
    throw toDetectionError(error);
  } finally {
    // An empty folder that stays behind does no harm, and it must not hide the list.
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function createClaudeDetectionSource(options: ClaudeDetectorOptions): DetectionSource {
  return {
    provider: options.provider,
    getCacheKey: () => claudeCacheKey(options),
    detect: () => detectClaudeModels(options),
  };
}
