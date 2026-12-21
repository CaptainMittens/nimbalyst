/**
 * Grok Build agent provider (xAI).
 *
 * Runs `grok agent stdio` as a long-lived ACP v1 connection. Unlike the old
 * one-shot `grok -p` transport, ACP keeps stdin open for permissions, native
 * questions, and MCP delivery while preserving Grok's exact diff blocks.
 *
 * File tracking is `'tool-args'`, not `'structured'`: Grok reports rich diff
 * blocks for edits but has no delete or move tool, so the filesystem watcher
 * stays on to catch removals. `providerFileTracking.ts` is the declaration.
 */

import {
  GrokACPProtocol,
  type GrokACPPermissionDecision,
  type GrokACPPermissionRequest,
  type GrokAskUserQuestionHandler,
} from '../protocols/GrokACPProtocol';
import { DEFAULT_MODELS } from '../../modelConstants';
import type { AIModel, AIProviderType } from '../types';
import type { MCPServerConfig } from '../../../types/MCPServerConfig';
import { generateToolPattern } from '../permissions/toolPermissionHelpers';
import { handleToolPermissionFallback } from './claudeCode/toolAuthorization';
import { isSessionHarnessed } from './claudeCode/isSessionHarnessed';
import { runDetection } from '../modelCatalog/detectedModelCatalog';
import { inRowIdOrder } from '../modelCatalog/recordOrder';
import {
  HeadlessCliAgentProvider,
  runHeadlessModelList,
  type HeadlessCliAgentDescriptor,
  type HeadlessCliEnvironmentLoaders,
} from './HeadlessCliAgentProvider';

const DESCRIPTOR: HeadlessCliAgentDescriptor = {
  providerName: 'grok-build' as AIProviderType,
  displayName: 'Grok Build',
  description: 'xAI Grok Build CLI agent over the Agent Client Protocol',
  executableName: 'grok',
  // The installer writes the real binary to `~/.grok/bin` and symlinks
  // `~/.local/bin`. It also symlinks `~/.local/bin/agent`, which the Cursor
  // installer claims too — never probe for that name.
  homeRelativeInstallPaths: ['.grok/bin/grok', '.local/bin/grok'],
  notInstalledMessage:
    'The Grok CLI is not installed. Install it with:\n\n'
    + '  curl -fsSL https://x.ai/cli/install.sh | bash\n\n'
    + 'Then run `grok login` to authenticate.',
  notLoggedInMessage:
    'Grok is not signed in. Run `grok login` in your terminal, then try again.',
  permissionModeMessage: 'Grok Build permission request could not be delivered.',
  supportsToolPermissions: true,
};

/** `grok models` may take 10 seconds. */
const MODEL_LIST_CLI = {
  executableName: DESCRIPTOR.executableName,
  displayName: DESCRIPTOR.displayName,
  timeoutMs: 10_000,
};

export class GrokBuildProvider extends HeadlessCliAgentProvider {
  static readonly DEFAULT_MODEL = DEFAULT_MODELS['grok-build'];

  protected readonly descriptor = DESCRIPTOR;
  protected readonly protocol: GrokACPProtocol;

  private static mcpConfigLoader: ((workspacePath?: string) => Promise<Record<string, MCPServerConfig>>) | null = null;
  private static shellEnvironmentLoader: (() => Record<string, string> | null) | null = null;
  private static enhancedPathLoader: (() => string) | null = null;
  private static grokPathLoader: (() => string | null) | null = null;
  private static askUserQuestionHandler: GrokAskUserQuestionHandler | null = null;

  constructor(deps?: { protocol?: GrokACPProtocol }) {
    super(GrokBuildProvider.loaders());
    this.protocol = deps?.protocol ?? new GrokACPProtocol({
      onPermissionRequest: (request) => this.handleProtocolPermissionRequest(request),
      onAskUserQuestion: GrokBuildProvider.askUserQuestionHandler ?? undefined,
    });
  }

  private static loaders(): HeadlessCliEnvironmentLoaders {
    return {
      mcpConfigLoader: GrokBuildProvider.mcpConfigLoader,
      shellEnvironmentLoader: GrokBuildProvider.shellEnvironmentLoader,
      enhancedPathLoader: GrokBuildProvider.enhancedPathLoader,
      executablePathLoader: GrokBuildProvider.grokPathLoader,
    };
  }

  protected getLoaders(): HeadlessCliEnvironmentLoaders {
    return GrokBuildProvider.loaders();
  }

  protected configureProtocol(executablePath: string, env: Record<string, string> | null): void {
    this.protocol.setGrokPath(executablePath);
    this.protocol.setProcessEnv(env);
    this.protocol.setAskUserQuestionHandler(GrokBuildProvider.askUserQuestionHandler);
  }

  protected getDefaultModelId(): string {
    return GrokBuildProvider.DEFAULT_MODEL;
  }

  // --- Static injection setters (Electron main process, at startup) ---

  static setMCPConfigLoader(loader: ((workspacePath?: string) => Promise<Record<string, MCPServerConfig>>) | null): void {
    GrokBuildProvider.mcpConfigLoader = loader;
  }

  static setShellEnvironmentLoader(loader: (() => Record<string, string> | null) | null): void {
    GrokBuildProvider.shellEnvironmentLoader = loader;
  }

  static setEnhancedPathLoader(loader: (() => string) | null): void {
    GrokBuildProvider.enhancedPathLoader = loader;
  }

  static setGrokPathLoader(loader: (() => string | null) | null): void {
    GrokBuildProvider.grokPathLoader = loader;
  }

  static setAskUserQuestionHandler(handler: GrokAskUserQuestionHandler | null): void {
    GrokBuildProvider.askUserQuestionHandler = handler;
  }

  private async handleProtocolPermissionRequest(
    request: GrokACPPermissionRequest,
  ): Promise<GrokACPPermissionDecision> {
    const permissionsPath = request.permissionsPath || request.workspacePath;
    const trust = GrokBuildProvider.trustChecker?.(permissionsPath);
    if (!trust) return { decision: 'allow' as const, scope: 'once' as const };
    if (!trust.trusted) return { decision: 'deny' as const, scope: 'once' as const };
    if (trust.mode === 'bypass-all') {
      return { decision: 'allow' as const, scope: 'once' as const };
    }
    if (
      trust.mode === 'allow-all'
      && ['Edit', 'Write', 'Read', 'Glob', 'Grep', 'LS', 'NotebookEdit'].includes(request.toolName)
    ) {
      return { decision: 'allow' as const, scope: 'once' as const };
    }

    const input = request.toolInput ?? {};
    const pattern = generateToolPattern(request.toolName, input);
    if (
      GrokBuildProvider.permissionPatternChecker
      && await GrokBuildProvider.permissionPatternChecker(permissionsPath, pattern)
    ) {
      this.permissions.sessionApprovedPatterns.add(pattern);
      return { decision: 'allow' as const, scope: 'always' as const };
    }

    const authorization = await handleToolPermissionFallback(
      {
        permissions: this.permissions,
        logSecurity: (message, data) => this.logSecurity(message, data),
        logAgentMessage: (sessionId, content) =>
          this.logAgentMessage(sessionId, this.getProviderName(), 'output', content),
        emit: (event, payload) => this.emit(event, payload),
        pollForPermissionResponse: (sessionId, requestId, signal) =>
          this.pollForPermissionResponse(sessionId, requestId, signal),
        savePattern: GrokBuildProvider.permissionPatternSaver ?? undefined,
        logError: (message, error) => console.error(message, error),
      },
      {
        toolName: request.toolName,
        input,
        options: { signal: request.signal, toolUseID: request.requestId },
        sessionId: request.nimbalystSessionId,
        workspacePath: permissionsPath,
        // A harnessed session never uses the fallback prompt (it cannot keep a harness ask human-only).
        harnessed: await isSessionHarnessed(request.nimbalystSessionId),
      },
    );
    return {
      decision: authorization.behavior === 'allow' ? 'allow' as const : 'deny' as const,
      scope: 'once' as const,
    };
  }

  /**
   * Grok exposes its catalog via `grok models`, which needs a login. A signed-out
   * CLI still exits 0 and prints "You are not authenticated" where the list should
   * be. `runHeadlessModelList` reads that text as a missing sign-in, so the check
   * fails as `needs-sign-in` and the saved list stays in use.
   *
   * The list is deliberately not hand-curated here: a static list is exactly
   * the drift that hid newly released models. The catalog keeps the last list
   * that the CLI printed. If the CLI cannot be reached and no list is saved,
   * return only the default so the picker is never empty.
   *
   * The rows come in the order of their ids, whatever order the CLI prints, so
   * that the same models at the next check read as no change.
   */
  static async getModels(): Promise<AIModel[]> {
    const command = GrokBuildProvider.grokPathLoader?.() ?? 'grok';
    const { state } = await runDetection({
      provider: DESCRIPTOR.providerName,
      getCacheKey: () => command,
      detect: async () => {
        const ids = await runHeadlessModelList(command, ['models'], MODEL_LIST_CLI, GrokBuildProvider.loaders(), parseGrokModelList);
        return inRowIdOrder(ids.map((id) => ({ rowId: `grok-build:${id}`, model: id, displayName: id })));
      },
    });
    const toRow = (id: string, name: string): AIModel => ({ id, name, provider: 'grok-build' as AIProviderType });
    if (state.models) return state.models.map((record) => toRow(record.rowId, record.displayName));
    const defaultId = bareModelId(DEFAULT_MODELS['grok-build']);
    return [toRow(`grok-build:${defaultId}`, defaultId)];
  }

  static getDefaultModel(): string {
    return DEFAULT_MODELS['grok-build'];
  }
}

/** Strip the `provider:` namespace the host uses from a stored model id. */
export function bareModelId(modelId: string): string {
  const separator = modelId.indexOf(':');
  return separator === -1 ? modelId : modelId.slice(separator + 1);
}

/**
 * Parse `grok models` output.
 *
 * ```
 * Default model: grok-4.6
 *
 * Available models:
 *   * grok-4.6 (default)
 *   - grok-4.5
 * ```
 */
export function parseGrokModelList(output: string): string[] {
  const ids: string[] = [];
  for (const line of output.split('\n')) {
    const match = /^\s*[*-]\s+(\S+)/.exec(line);
    if (match) ids.push(match[1]);
  }
  return [...new Set(ids)];
}
