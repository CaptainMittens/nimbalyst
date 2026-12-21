/**
 * Chat provider for any server that speaks the OpenAI chat-completions API
 * (#1568, #726, #1163): vLLM, Ollama, llama.cpp, OpenRouter and the like.
 *
 * Built on LMStudioProvider, which owns the streaming and tool loop. What this
 * adds is a list of user-named endpoints, each with a base URL and an optional
 * bearer key. The selected model id carries the endpoint:
 * `openai-compatible:<endpointId>/<model-id>`.
 *
 * Endpoint details are not passed in the session config. The host registers a
 * resolver (see configureEndpoints), and the provider reads the endpoint at
 * every turn, so an edited URL or key applies to the next message and a
 * removed endpoint produces an error rather than a request to a stale URL.
 */

import { LMStudioProvider, explainModelListFetchError } from './LMStudioProvider';
import { AgentCapabilities, BUILTIN_AGENT_CAPABILITIES } from '../agentCapabilities';
import type { AIModel, AIProviderType, DocumentContext, ProviderConfig, StreamChunk } from '../types';
import { runDetection } from '../modelCatalog/detectedModelCatalog';
import { inRowIdOrder } from '../modelCatalog/recordOrder';
import { ModelDetectionError, type DetectedModelRecord } from '../modelCatalog/types';
import {
  OPENAI_COMPATIBLE_PROVIDER,
  assertHttpBaseUrl,
  formatOpenAICompatibleModelId,
  parseOpenAICompatibleModelId,
  resolveApiRoot,
  type ResolvedOpenAICompatibleEndpoint,
} from './openAICompatible/openAICompatibleEndpoints';

export interface OpenAICompatibleEndpointSource {
  /** Every configured endpoint with its key, for model discovery. */
  list: () => Promise<ResolvedOpenAICompatibleEndpoint[]>;
  /** One endpoint with its key, or null when it no longer exists. */
  resolve: (endpointId: string) => Promise<ResolvedOpenAICompatibleEndpoint | null>;
}

const MODEL_LIST_TIMEOUT_MS = 5000;

/**
 * Every endpoint failed. The failure has each message, one after the other. It keeps
 * the reason that all of them share, and counts as a plain failed check when they differ.
 */
function combineFailures(failures: ModelDetectionError[]): ModelDetectionError {
  const reason = new Set(failures.map((failure) => failure.reason)).size === 1 ? failures[0].reason : 'check-failed';
  return new ModelDetectionError(reason, failures.map((failure) => failure.message).join('; '));
}

export class OpenAICompatibleProvider extends LMStudioProvider {
  private static endpointSource: OpenAICompatibleEndpointSource | null = null;

  /** Called once by the host (Electron main) with settings-backed lookups. */
  static configureEndpoints(source: OpenAICompatibleEndpointSource | null): void {
    OpenAICompatibleProvider.endpointSource = source;
  }

  private endpointId: string | null = null;
  private modelId: string | null = null;
  private apiKey: string | undefined;

  constructor() {
    super();
    this.displayName = 'OpenAI-compatible endpoint';
    this.logSource = OPENAI_COMPATIBLE_PROVIDER;
  }

  async initialize(config: ProviderConfig): Promise<void> {
    this.config = config;
    const parsed = parseOpenAICompatibleModelId(config.model ?? '');
    if (!parsed) {
      throw new Error(
        `"${config.model ?? ''}" is not an OpenAI-compatible endpoint model. Pick a model from an endpoint in Settings.`,
      );
    }
    this.endpointId = parsed.endpointId;
    this.modelId = parsed.modelId;
    this.resolvedModel = parsed.modelId;
    await this.loadEndpoint();
  }

  async *sendMessage(
    message: string,
    documentContext?: DocumentContext,
    sessionId?: string,
    messages?: any[],
    workspacePath?: string,
    attachments?: any[],
  ): AsyncIterableIterator<StreamChunk> {
    // Re-read the endpoint every turn so an edited URL or key applies without
    // restarting the session.
    try {
      await this.loadEndpoint();
    } catch (error) {
      yield { type: 'error', error: error instanceof Error ? error.message : String(error) };
      return;
    }
    yield* super.sendMessage(message, documentContext, sessionId, messages, workspacePath, attachments);
  }

  private async loadEndpoint(): Promise<void> {
    const source = OpenAICompatibleProvider.endpointSource;
    if (!source) {
      throw new Error('OpenAI-compatible endpoints are not available in this app.');
    }
    if (!this.endpointId) {
      throw new Error('No OpenAI-compatible model is selected for this session.');
    }
    const endpoint = await source.resolve(this.endpointId);
    if (!endpoint) {
      throw new Error(
        `The OpenAI-compatible endpoint "${this.endpointId}" for model "${this.modelId}" was removed. ` +
        'Pick a model from an existing endpoint.',
      );
    }
    assertHttpBaseUrl(endpoint.baseUrl, endpoint.name);
    this.baseUrl = resolveApiRoot(endpoint.baseUrl);
    this.displayName = endpoint.name;
    this.apiKey = endpoint.apiKey || undefined;
  }

  protected getRequestHeaders(): Record<string, string> {
    return OpenAICompatibleProvider.headersFor(this.apiKey);
  }

  protected chatCompletionsUrl(): string {
    return `${this.baseUrl}/chat/completions`;
  }

  getAgentCapabilities(): AgentCapabilities {
    return BUILTIN_AGENT_CAPABILITIES[OPENAI_COMPATIBLE_PROVIDER];
  }

  private static headersFor(apiKey: string | undefined): Record<string, string> {
    // No key means no Authorization header at all, not an empty bearer.
    return {
      'Content-Type': 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    };
  }

  /** Model ids the endpoint reports at `<api root>/models`. Throws on failure. */
  static async fetchEndpointModelIds(endpoint: ResolvedOpenAICompatibleEndpoint): Promise<string[]> {
    assertHttpBaseUrl(endpoint.baseUrl, endpoint.name);
    const apiRoot = resolveApiRoot(endpoint.baseUrl);
    const response = await fetch(`${apiRoot}/models`, {
      headers: OpenAICompatibleProvider.headersFor(endpoint.apiKey),
      signal: AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS),
    });
    if (!response.ok) {
      // A key that the endpoint rejects is the one failure that a user fixes in Settings.
      const reason = response.status === 401 || response.status === 403 ? 'needs-sign-in' : 'check-failed';
      throw new ModelDetectionError(reason, `${endpoint.name} returned ${response.status} ${response.statusText} for ${apiRoot}/models`);
    }
    const body = await response.json();
    const data = Array.isArray(body?.data) ? body.data : [];
    return data
      .map((entry: any) => (typeof entry?.id === 'string' ? entry.id : null))
      .filter((id: string | null): id is string => !!id);
  }

  /** The picker rows for one endpoint: the ids that the server listed, then the user's manual ids, each once. */
  private static rowsForEndpoint(endpoint: ResolvedOpenAICompatibleEndpoint, listed: string[]): AIModel[] {
    const ids = [...new Set([...listed, ...(endpoint.manualModelIds ?? [])])];
    return ids.map((modelId) => ({
      id: formatOpenAICompatibleModelId(endpoint.id, modelId),
      name: `${endpoint.name} / ${modelId}`,
      provider: OPENAI_COMPATIBLE_PROVIDER as AIProviderType,
    }));
  }

  /**
   * Every endpoint's models: what the server lists plus the user's manual ids.
   * The list is not curated; an endpoint whose listing fails still offers its
   * manual ids.
   *
   * This is the raw read. It never serves a saved list, so "Test connection" in
   * Settings shows what the endpoints answer now. The picker reads `getModels`.
   */
  static async listModels(endpoints?: ResolvedOpenAICompatibleEndpoint[]): Promise<AIModel[]> {
    const list = endpoints ?? (await OpenAICompatibleProvider.endpointSource?.list()) ?? [];
    const perEndpoint = await Promise.all(list.map(async (endpoint) => {
      let listed: string[] = [];
      try {
        listed = await OpenAICompatibleProvider.fetchEndpointModelIds(endpoint);
      } catch (error) {
        console.warn(`[OpenAICompatible] Could not list models for endpoint ${endpoint.id}:`, error instanceof Error ? error.message : String(error));
      }
      return OpenAICompatibleProvider.rowsForEndpoint(endpoint, listed);
    }));
    return perEndpoint.flat();
  }

  /**
   * Every endpoint's models for the picker. The catalog keeps the last list that
   * the endpoints reported, under their URLs. An endpoint that cannot be reached
   * leaves that list in use. The rows come from the endpoints as they are now:
   * a renamed endpoint shows its new name, a removed one shows nothing, and the
   * user's manual ids always show. The saved list holds only what the servers listed.
   */
  static async getModels(): Promise<AIModel[]> {
    const endpoints = (await OpenAICompatibleProvider.endpointSource?.list()) ?? [];
    // With no endpoint there is nothing to check, so no check is recorded.
    if (endpoints.length === 0) return [];
    const { state } = await runDetection({
      provider: OPENAI_COMPATIBLE_PROVIDER,
      getCacheKey: () => OpenAICompatibleProvider.endpointsCacheKey(endpoints),
      detect: () => OpenAICompatibleProvider.detectEndpointModels(endpoints),
    });
    const saved = (state.models ?? []).map((record) => parseOpenAICompatibleModelId(record.rowId));
    return endpoints.flatMap((endpoint) => OpenAICompatibleProvider.rowsForEndpoint(
      endpoint,
      saved.flatMap((entry) => (entry?.endpointId === endpoint.id ? [entry.modelId] : [])),
    ));
  }

  /**
   * The saved list is good for these endpoints: the API root of each, sorted, so that
   * the order of the endpoints does not matter. A login, a query and a fragment in a URL
   * stay out, so the key never holds a secret.
   */
  private static endpointsCacheKey(endpoints: ResolvedOpenAICompatibleEndpoint[]): string {
    const roots = endpoints.flatMap((endpoint) => {
      try {
        const url = new URL(resolveApiRoot(endpoint.baseUrl));
        url.username = '';
        url.password = '';
        url.search = '';
        url.hash = '';
        return [url.toString()];
      } catch {
        // Not a URL. The check of this endpoint fails by itself.
        return [];
      }
    });
    return roots.sort().join('|');
  }

  /**
   * Ask every endpoint for its models. An endpoint that answers counts, and one that
   * fails does not stop the others: the list is what the endpoints that answered
   * report. The check fails only when no endpoint answers.
   */
  private static async detectEndpointModels(endpoints: ResolvedOpenAICompatibleEndpoint[]): Promise<DetectedModelRecord[]> {
    const answers = await Promise.allSettled(
      endpoints.map((endpoint) => OpenAICompatibleProvider.fetchEndpointModelIds(endpoint)),
    );
    const failures: ModelDetectionError[] = [];
    const records: DetectedModelRecord[] = [];
    answers.forEach((answer, index) => {
      const endpoint = endpoints[index];
      if (answer.status === 'rejected') {
        failures.push(explainModelListFetchError(answer.reason, endpoint.name, MODEL_LIST_TIMEOUT_MS));
        return;
      }
      for (const modelId of new Set(answer.value)) {
        records.push({
          rowId: formatOpenAICompatibleModelId(endpoint.id, modelId),
          model: modelId,
          displayName: `${endpoint.name} / ${modelId}`,
        });
      }
    });
    if (failures.length === endpoints.length) throw combineFailures(failures);
    return inRowIdOrder(records);
  }

  /** No built-in default: the user picks a model from one of their endpoints. */
  static getDefaultModel(): string {
    return '';
  }
}
