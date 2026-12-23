/**
 * LMStudio provider for local models (OpenAI-compatible API)
 */

import { BaseAIProvider } from '../AIProvider';
import { AgentCapabilities, BUILTIN_AGENT_CAPABILITIES } from '../agentCapabilities';
import { promises as fs } from 'fs';
import * as path from 'path';
import {
  DocumentContext,
  ProviderConfig,
  ProviderCapabilities,
  StreamChunk,
  AIModel,
  ModelIdentifier
} from '../types';
import { buildUserMessageAddition } from './documentContextUtils';
import { decodeJsonStringPrefix, findJsonStringEnd } from './jsonStringFragment';
import { LMSTUDIO_DEFAULT_BASE_URL } from './lmStudioDefaults';
import { getCatalogState, runDetection } from '../modelCatalog/detectedModelCatalog';
import { inRowIdOrder } from '../modelCatalog/recordOrder';
import { ModelDetectionError, type DetectedModelRecord } from '../modelCatalog/types';

/** A model list request may take 5 seconds. */
const MODEL_LIST_TIMEOUT_MS = 5_000;

/** The reply limit of a row. LM Studio does not report one. */
const LISTED_MODEL_MAX_TOKENS = 4096;

/** The failure for a reply that is not a list of models. */
function unreadableModelList(product: string): ModelDetectionError {
  return new ModelDetectionError('check-failed', `${product} returned a model list that the app cannot read`);
}

/**
 * The failure that the catalog shows when a request for a model list does not
 * complete: the server did not answer in time, the connection failed, or the
 * reply is not JSON. Any other error counts as a failed check with its own message.
 */
export function explainModelListFetchError(error: unknown, product: string, timeoutMs: number): ModelDetectionError {
  if (error instanceof ModelDetectionError) return error;
  // `AbortSignal.timeout` aborts the request with a `TimeoutError`.
  if ((error as { name?: unknown } | null)?.name === 'TimeoutError') {
    return new ModelDetectionError('cannot-reach', `${product} did not answer within ${timeoutMs / 1000} seconds`);
  }
  // `Response.json` rejects with a `SyntaxError` when the body is not JSON.
  if (error instanceof SyntaxError) return unreadableModelList(product);
  // `fetch` rejects with a `TypeError` for every network failure.
  if (error instanceof TypeError) {
    return new ModelDetectionError('cannot-reach', `Cannot reach ${product}`);
  }
  return new ModelDetectionError('check-failed', error instanceof Error ? error.message : String(error));
}

interface LMStudioConfig extends ProviderConfig {
  baseUrl?: string;  // Default: LMSTUDIO_DEFAULT_BASE_URL
}

/** One executed tool call, in the shape needed to send it back to the model. */
interface CompletedToolCall {
  id: string;
  name: string;
  argumentsJson: string;
  resultContent: string;
}

/** A tool call being assembled from streamed fragments. */
interface PendingToolCall {
  index: number;
  id: string;
  name: string;
  args: string;
  /** Live editor streaming state, for streamContent only. */
  stream?: { started: boolean; ended: boolean; sent: string; config: any; rawContent?: string };
}

interface CompletionRoundResult {
  content: string;
  toolCalls: CompletedToolCall[];
  usage?: { input_tokens?: number; output_tokens?: number };
  /** An error chunk was already yielded; the turn ends. */
  errored: boolean;
}

function stringifyToolValue(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
}

export class LMStudioProvider extends BaseAIProvider {
  protected baseUrl: string = LMSTUDIO_DEFAULT_BASE_URL;
  private abortController: AbortController | null = null;
  protected resolvedModel: string | null = null;

  /** Name used in user-facing errors and console logs. */
  protected displayName: string = 'LMStudio';
  /** `source` written with agent messages and errors. */
  protected logSource: string = 'lmstudio';

  protected getRequestHeaders(): Record<string, string> {
    return { 'Content-Type': 'application/json' };
  }

  protected chatCompletionsUrl(): string {
    return `${this.baseUrl}/v1/chat/completions`;
  }

  // DEFAULT_MODEL is a UI placeholder — the actual model is resolved from
  // LM Studio's /v1/models endpoint during initialize() and stored in resolvedModel.
  static readonly DEFAULT_MODEL = 'lmstudio:local-model';

  async initialize(config: LMStudioConfig): Promise<void> {
    this.config = config;
    this.baseUrl = config.baseUrl || LMSTUDIO_DEFAULT_BASE_URL;

    // Test connection and discover the actual loaded model
    try {
      const response = await fetch(`${this.baseUrl}/v1/models`, {
        signal: AbortSignal.timeout(5000) // 5 second timeout
      });
      if (!response.ok) {
        throw new Error(`LMStudio server not responding at ${this.baseUrl}. Please ensure LMStudio is running and has a model loaded.`);
      }

      // Discover the actual model ID from LM Studio instead of using "local-model"
      const data = await response.json();
      if (data.data && data.data.length > 0) {
        this.resolvedModel = data.data[0].id;
        console.log(`[LMStudio] Resolved model: ${this.resolvedModel}`);
      } else {
        throw new Error(`LMStudio is running but no model is loaded. Please load a model in LMStudio first.`);
      }
    } catch (error: any) {
      if (error.cause?.code === 'ECONNREFUSED' || error.message?.includes('fetch failed')) {
        throw new Error(`Cannot connect to LMStudio at ${this.baseUrl}. Please ensure:\n1. LMStudio is running\n2. A model is loaded in LMStudio\n3. The local server is started (look for "Local Server" in LMStudio)`);
      }
      throw error;
    }
  }

  async *sendMessage(
    message: string,
    documentContext?: DocumentContext,
    sessionId?: string,
    messages?: any[],
    workspacePath?: string,
    attachments?: any[]
  ): AsyncIterableIterator<StreamChunk> {
    // Build system prompt (no longer includes document context - that's in user message now)
    const systemPrompt = this.buildSystemPrompt(documentContext);

    // Append document context to message using pre-built prompts from DocumentContextService
    const { userMessageAddition, messageWithContext } = buildUserMessageAddition(message, documentContext);
    message = messageWithContext;

    // Emit prompt additions for debugging UI
    const hasAttachments = attachments && attachments.length > 0;
    if (sessionId && (systemPrompt || userMessageAddition || hasAttachments)) {
      // Build attachment summaries (don't include full base64 data, just metadata)
      const attachmentSummaries = attachments?.map(att => ({
        type: att.type,
        filename: att.filename || (att.filepath ? path.basename(att.filepath) : 'unknown'),
        mimeType: att.mimeType,
        filepath: att.filepath
      })) || [];

      this.emit('promptAdditions', {
        sessionId,
        systemPromptAddition: systemPrompt || null,
        userMessageAddition: userMessageAddition,
        attachments: attachmentSummaries,
        timestamp: Date.now()
      });
    }

    // Create abort controller for this request
    this.abortController = new AbortController();
    const abortSignal = this.abortController.signal;

    // Build messages array for OpenAI-compatible API
    const apiMessages: any[] = [
      { role: 'system', content: systemPrompt }
    ];

    // Add existing messages if provided
    if (messages && messages.length > 0) {
      await this.appendHistoryMessages(apiMessages, messages);
    }

    // Add the new user message (check for attachments)
    if (!message || message.trim() === '') {
      throw new Error(`Cannot send empty message to ${this.displayName}`);
    }

    // Check if current message has attachments (images)
    if (attachments && attachments.length > 0) {
      const content: any[] = [];

      // Add images first
      for (const attachment of attachments) {
        if (attachment.type === 'image') {
          try {
            const fileBuffer = await fs.readFile(attachment.filepath);
            const base64Data = fileBuffer.toString('base64');

            content.push({
              type: 'image_url',
              image_url: {
                url: `data:${attachment.mimeType};base64,${base64Data}`
              }
            });
          } catch (error) {
            console.error('[LMStudioProvider] Failed to read attachment:', error);
          }
        }
      }

      // Add text content
      content.push({
        type: 'text',
        text: message
      });

      apiMessages.push({ role: 'user', content });
    } else {
      // No attachments, use simple text content
      apiMessages.push({ role: 'user', content: message });
    }

    // Log the input message
    // CRITICAL: Must await to ensure user message is persisted before proceeding
    if (sessionId) {
      await this.logAgentMessage(
        sessionId,
        this.logSource,
        'input',
        message,
        this.withPromptProvenanceMetadata(documentContext),
      );
    }

    // Use the centralized tool system (OpenAI-compatible format)
    const tools = this.getToolsInOpenAIFormat();

    const baseRequest: any = {
      model: this.resolvedModel || this.config.model || 'local-model',
      max_tokens: this.config.maxTokens || 4096,
      temperature: this.config.temperature || 0.7,
      tools: tools,
      tool_choice: 'auto',  // Let the model decide when to use tools
      stream: true,
      // Request usage data in streaming response (OpenAI-compatible extension)
      stream_options: { include_usage: true }
    };

    // Apply response format if specified (extension chat completions)
    // LM Studio uses OpenAI-compatible format
    if (this.config.responseFormat && this.config.responseFormat.type !== 'text') {
      if (this.config.responseFormat.type === 'json_object') {
        baseRequest.response_format = { type: 'json_object' };
      } else if (this.config.responseFormat.type === 'json_schema' && this.config.responseFormat.schema) {
        baseRequest.response_format = {
          type: 'json_schema',
          json_schema: {
            name: this.config.responseFormat.name || 'response',
            schema: this.config.responseFormat.schema,
            strict: this.config.responseFormat.strict ?? true,
          },
        };
      }
    }

    let fullContent = '';
    let usageTotals: { input_tokens: number; output_tokens: number } | undefined;

    try {
      // Tool loop (#1951): keep requesting completions, feeding tool results
      // back, until the model answers without calling a tool or the user
      // stops the turn. There is deliberately no round cap.
      for (let round = 0; ; round++) {

        console.log(`[${this.displayName}] Sending request with tools:`, {
          model: baseRequest.model,
          round,
          messagesCount: apiMessages.length,
          toolsCount: tools.length,
        });

        const roundResult: CompletionRoundResult = yield* this.streamCompletionRound(
          { ...baseRequest, messages: apiMessages },
          sessionId,
          abortSignal,
        );

        if (roundResult.usage) {
          usageTotals = {
            input_tokens: (usageTotals?.input_tokens || 0) + (roundResult.usage.input_tokens || 0),
            output_tokens: (usageTotals?.output_tokens || 0) + (roundResult.usage.output_tokens || 0),
          };
        }
        if (roundResult.content) {
          fullContent += (fullContent ? '\n\n' : '') + roundResult.content;
        }
        if (roundResult.errored) {
          return;
        }
        if (roundResult.toolCalls.length === 0 || abortSignal.aborted) {
          break;
        }

        apiMessages.push({
          role: 'assistant',
          content: roundResult.content || null,
          tool_calls: roundResult.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.argumentsJson },
          })),
        });
        for (const tc of roundResult.toolCalls) {
          apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: tc.resultContent });
        }
      }

      // Ensure we send a complete event
      yield {
        type: 'complete',
        content: fullContent,
        isComplete: true,
        ...(usageTotals && {
          usage: {
            input_tokens: usageTotals.input_tokens,
            output_tokens: usageTotals.output_tokens,
            total_tokens: usageTotals.input_tokens + usageTotals.output_tokens
          }
        })
      };

    } catch (error: any) {
      if (error.name === 'AbortError') {
        console.log('Request was aborted');
        yield {
          type: 'complete',
          isComplete: true
        };
      } else {
        console.error(`${this.displayName} error:`, error);

        // Log error to database
        this.logError(sessionId, this.logSource, error, 'catch_block');

        yield {
          type: 'error',
          error: error.message
        };
      }
    } finally {
      this.abortController = null;
    }
  }

  /**
   * Rebuild prior session messages in chat-completions format. Tool messages
   * carry their call in `toolCall` with empty `content`; they become an
   * assistant `tool_calls` entry followed by a `tool` result so the model sees
   * what it already did (#1951).
   */
  protected async appendHistoryMessages(apiMessages: any[], messages: any[]): Promise<void> {
    // Assistant message that owns the current run of consecutive tool results.
    let toolOwner: any | null = null;

    for (const msg of messages) {
      if (msg.role === 'tool') {
        const toolCall = msg.toolCall;
        if (!toolCall?.name) {
          continue;
        }
        if (!toolOwner) {
          const last = apiMessages[apiMessages.length - 1];
          if (last && last.role === 'assistant' && typeof last.content === 'string' && !last.tool_calls) {
            toolOwner = last;
          } else {
            toolOwner = { role: 'assistant', content: null };
            apiMessages.push(toolOwner);
          }
          toolOwner.tool_calls = [];
        }
        const id = toolCall.id || `tool_${apiMessages.length}`;
        toolOwner.tool_calls.push({
          id,
          type: 'function',
          function: { name: toolCall.name, arguments: stringifyToolValue(toolCall.arguments ?? {}) },
        });
        const resultContent = msg.content && msg.content.trim() !== ''
          ? msg.content
          : (toolCall.result !== undefined ? stringifyToolValue(toolCall.result) : 'Tool executed');
        apiMessages.push({ role: 'tool', tool_call_id: id, content: resultContent });
        continue;
      }

      // Skip messages with empty content
      if (!msg.content || msg.content.trim() === '') {
        continue;
      }
      toolOwner = null;

      // Check if message has attachments (images)
      if (msg.attachments && msg.attachments.length > 0) {
        // Build content array with images and text
        const content: any[] = [];

        // Add images first
        for (const attachment of msg.attachments) {
          if (attachment.type === 'image') {
            try {
              const fileBuffer = await fs.readFile(attachment.filepath);
              const base64Data = fileBuffer.toString('base64');

              content.push({
                type: 'image_url',
                image_url: {
                  url: `data:${attachment.mimeType};base64,${base64Data}`
                }
              });
            } catch (error) {
              console.error('[LMStudioProvider] Failed to read attachment:', error);
            }
          }
        }

        // Add text content
        content.push({
          type: 'text',
          text: msg.content
        });

        apiMessages.push({
          role: msg.role === 'user' ? 'user' : 'assistant',
          content
        });
      } else {
        // No attachments, use simple text content
        apiMessages.push({
          role: msg.role === 'user' ? 'user' : 'assistant',
          content: msg.content
        });
      }
    }
  }

  /**
   * Run one streamed /v1/chat/completions request. Text and streamed edits
   * are yielded as they arrive; tool calls run in index order once the
   * round's calls are final (finish_reason or end of stream). Returns the round's text and executed tool calls
   * so the caller can decide whether to continue the loop.
   */
  private async *streamCompletionRound(
    requestBody: any,
    sessionId: string | undefined,
    abortSignal: AbortSignal,
  ): AsyncGenerator<StreamChunk, CompletionRoundResult> {
    const result: CompletionRoundResult = { content: '', toolCalls: [], errored: false };

    // Make streaming request with tools
    const response = await fetch(this.chatCompletionsUrl(), {
      method: 'POST',
      headers: this.getRequestHeaders(),
      body: JSON.stringify(requestBody),
      signal: abortSignal
    });

    console.log(`[${this.displayName}] Response status:`, response.status, response.statusText);

    if (!response.ok) {
      throw new Error(`${this.displayName} returned ${response.status}: ${response.statusText}`);
    }

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error(`No response body from ${this.displayName}`);
    }

    const decoder = new TextDecoder();
    let buffer = '';
    // Text received this round that has not been persisted yet. Flushed
    // before the first tool call is logged so the transcript keeps the order
    // the model produced.
    let unloggedText = '';
    // Tool calls in this round, keyed by tool_calls[].index. Fragments of
    // different calls can interleave, so each call accumulates on its own and
    // runs only once the round's tool calls are final (#1951 review).
    const pendingCalls = new Map<number, PendingToolCall>();
    let lastIndex = -1;
    let chunkCount = 0;
    let streamDone = false;

    const flushText = async () => {
      if (sessionId && unloggedText) {
        const text = unloggedText;
        unloggedText = '';
        await this.logAgentMessage(sessionId, this.logSource, 'output', text);
      }
    };

    while (!streamDone) {
      const { done, value } = await reader.read();
      if (done) {
        console.log(`[${this.displayName}] Stream done, total chunks:`, chunkCount);
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (line.trim() === '') continue;
        if (line.trim() === 'data: [DONE]') {
          streamDone = true;
          break;
        }

        if (!line.startsWith('data: ')) continue;

        let json: any;
        try {
          json = JSON.parse(line.slice(6));
        } catch (error) {
          console.error(`Error parsing SSE data from ${this.displayName}:`, error, 'Line:', line);
          continue;
        }
        chunkCount++;

        // Check for error in the response (OpenAI format)
        if (json.error) {
          const errorMessage = json.error.message || json.error.type || JSON.stringify(json.error);
          console.error(`[${this.displayName}] Error in streaming response:`, errorMessage);
          this.logError(sessionId, this.logSource, new Error(errorMessage), 'streaming_response');
          await flushText();
          yield {
            type: 'error',
            error: errorMessage
          };
          result.errored = true;
          return result;
        }

        const delta = json.choices?.[0]?.delta;

        // Capture usage data if provided (OpenAI stream_options.include_usage)
        if (json.usage) {
          result.usage = {
            input_tokens: json.usage.prompt_tokens,
            output_tokens: json.usage.completion_tokens
          };
        }

        // Handle text content
        if (delta?.content) {
          result.content += delta.content;
          unloggedText += delta.content;
          yield {
            type: 'text',
            content: delta.content
          };
        }

        // Handle tool calls (OpenAI format)
        if (delta?.tool_calls) {
          for (const toolCall of delta.tool_calls) {
            let index: number;
            if (typeof toolCall.index === 'number') {
              index = toolCall.index;
            } else if (toolCall.id && ![...pendingCalls.values()].some((c) => c.id === toolCall.id)) {
              // Servers that omit index: a new id starts the next call.
              index = pendingCalls.size === 0 ? 0 : Math.max(...pendingCalls.keys()) + 1;
            } else {
              index = lastIndex;
            }
            if (index < 0) continue;
            lastIndex = index;

            let call = pendingCalls.get(index);
            if (!call) {
              call = { index, id: '', name: '', args: '' };
              pendingCalls.set(index, call);
            }
            if (toolCall.id) call.id = toolCall.id;
            if (toolCall.function?.name) call.name = toolCall.function.name;
            if (toolCall.function?.arguments) call.args += toolCall.function.arguments;

            // streamContent streams its content into the editor while the
            // arguments arrive; the tool call itself is recorded at finalise.
            if (call.name === 'streamContent' && toolCall.function?.arguments) {
              yield* this.streamContentProgress(call);
            }
          }
        }

        // The model finished this choice: its tool calls are final.
        if (json.choices?.[0]?.finish_reason && pendingCalls.size > 0) {
          yield* this.finalizeToolCalls(pendingCalls, sessionId, result, flushText);
        }
      }
    }

    // Calls still pending when the stream ends (no finish_reason sent).
    if (pendingCalls.size > 0) {
      yield* this.finalizeToolCalls(pendingCalls, sessionId, result, flushText);
    }

    await flushText();
    return result;
  }

  /** Run every pending call in index order, then clear them. */
  private async *finalizeToolCalls(
    pendingCalls: Map<number, PendingToolCall>,
    sessionId: string | undefined,
    result: CompletionRoundResult,
    flushText: () => Promise<void>,
  ): AsyncGenerator<StreamChunk, void> {
    const calls = [...pendingCalls.values()].sort((a, b) => a.index - b.index);
    pendingCalls.clear();
    for (const call of calls) {
      if (!call.id) call.id = `tool-${Date.now()}-${call.index}`;
      if (call.name === 'streamContent' && call.stream?.started) {
        yield* this.recordStreamedContent(call, sessionId, result, flushText);
        continue;
      }
      const trimmed = call.args.trim();
      let args: any = {};
      if (trimmed) {
        try {
          args = JSON.parse(trimmed);
        } catch {
          // Never run a tool with arguments we could not read.
          const error = `The model sent arguments for ${call.name || 'a tool'} that are not valid JSON.`;
          yield { type: 'tool_error', toolError: { name: call.name, arguments: { raw: trimmed }, error, result: { success: false, error } } };
          const resultContent = JSON.stringify({ success: false, error });
          if (sessionId) {
            await flushText();
            this.logToolUseAndResult(sessionId, call.id, call.name, { raw: trimmed }, resultContent, true);
          }
          result.toolCalls.push({ id: call.id, name: call.name, argumentsJson: trimmed, resultContent });
          continue;
        }
      }
      yield* this.runToolCall(
        { id: call.id, function: { name: call.name } },
        args,
        trimmed || '{}',
        sessionId,
        result,
        flushText,
      );
    }
  }

  /** Stream the `content` argument of a streamContent call as it arrives. */
  private async *streamContentProgress(call: PendingToolCall): AsyncGenerator<StreamChunk, void> {
    const buffer = call.args;
    if (!call.stream) {
      if (!buffer.includes('"content"')) return;
      const positionMatch = buffer.match(/"position"\s*:\s*"([^"]+)"/);
      const insertAfterMatch = buffer.match(/"insertAfter"\s*:\s*"([^"]+)"/);
      // Default to cursor if position not found yet
      const position = positionMatch ? positionMatch[1] : 'cursor';
      call.stream = {
        started: true,
        ended: false,
        sent: '',
        config: {
          position,
          insertAfter: insertAfterMatch ? insertAfterMatch[1] : undefined,
          insertAtEnd: position === 'end',
          mode: 'after',
        },
      };
      yield { type: 'stream_edit_start', config: call.stream.config };
    }
    const stream = call.stream;
    if (stream.ended) return;

    const contentMatch = buffer.match(/"content"\s*:\s*"/);
    if (!contentMatch || contentMatch.index === undefined) return;
    const contentStartIndex = contentMatch.index + contentMatch[0].length;

    // Find the closing quote of the content value, skipping escapes
    const contentEndIndex = findJsonStringEnd(buffer, contentStartIndex);

    if (contentEndIndex > 0) {
      const rawContent = buffer.substring(contentStartIndex, contentEndIndex);
      if (rawContent.length > stream.sent.length) {
        const unescaped = decodeJsonStringPrefix(rawContent.substring(stream.sent.length), true).text;
        if (unescaped.length > 0) yield { type: 'stream_edit_content', content: unescaped };
        stream.sent = rawContent;
      }
      stream.rawContent = rawContent;
      stream.ended = true;
      yield { type: 'stream_edit_end' };
      return;
    }

    // Content not complete yet: stream what is safe so far
    const partialContent = buffer.substring(contentStartIndex);
    if (partialContent.length > stream.sent.length) {
      const newContent = partialContent.substring(stream.sent.length);
      // Don't send an incomplete escape sequence
      const { text: unescaped, consumed } = decodeJsonStringPrefix(newContent);
      if (consumed > 0) {
        if (unescaped.length > 0) yield { type: 'stream_edit_content', content: unescaped };
        stream.sent = partialContent.substring(0, stream.sent.length + consumed);
      }
    }
  }

  /** Record a finished streamContent call as a tool call with its result. */
  private async *recordStreamedContent(
    call: PendingToolCall,
    sessionId: string | undefined,
    result: CompletionRoundResult,
    flushText: () => Promise<void>,
  ): AsyncGenerator<StreamChunk, void> {
    const stream = call.stream!;
    if (!stream.ended) {
      stream.ended = true;
      yield { type: 'stream_edit_end' };
    }
    const rawContent = stream.rawContent ?? stream.sent;
    const position = stream.config?.position || 'cursor';
    const toolResult = { success: true, message: 'Content streamed to editor' };

    if (sessionId) {
      await flushText();
      let fullArgs: any;
      try {
        fullArgs = JSON.parse(call.args);
      } catch {
        fullArgs = { content: rawContent, position };
      }
      this.logToolUseAndResult(sessionId, call.id, 'streamContent', fullArgs, JSON.stringify(toolResult), false);
    }

    // Yield tool_call event so AIService can track it
    yield {
      type: 'tool_call',
      toolCall: {
        id: call.id,
        name: 'streamContent',
        arguments: { content: rawContent, position },
        result: { success: true, output: 'Content streamed to editor' },
      },
    };

    result.toolCalls.push({
      id: call.id,
      name: 'streamContent',
      argumentsJson: call.args,
      resultContent: JSON.stringify(toolResult),
    });
  }

  private async *runToolCall(
    toolCall: any,
    args: any,
    argumentsJson: string,
    sessionId: string | undefined,
    result: CompletionRoundResult,
    flushText: () => Promise<void>,
  ): AsyncGenerator<StreamChunk, void> {
    const toolName = toolCall.function.name;
    let executionResult: any | undefined;
    let executionError: string | undefined;

    if (this.toolHandler) {
      const toolStartTime = Date.now();
      try {
        executionResult = await this.executeToolCall(toolName, args);
        console.log(`[${this.displayName}] ${toolName} execution completed in ${Date.now() - toolStartTime}ms`);
      } catch (error) {
        executionError = error instanceof Error ? error.message : 'Tool execution failed';
        const errorResult = (error as any)?.toolResult ?? { success: false, error: executionError };
        executionResult = errorResult;
        console.error(`[${this.displayName}] ${toolName} execution failed:`, error);
        yield {
          type: 'tool_error',
          toolError: {
            name: toolName,
            arguments: args,
            error: executionError,
            result: errorResult
          }
        };
      }
    } else {
      console.warn(`[${this.displayName}] No tool handler registered - skipping execution for ${toolName}`);
      executionError = 'Tool execution is not available in this session';
    }

    const toolId = toolCall.id || `tool-${Date.now()}`;
    const resultContent = executionResult !== undefined
      ? stringifyToolValue(executionResult)
      : (executionError ? JSON.stringify({ success: false, error: executionError }) : 'Tool executed');

    // Log tool call to database in format that UI can reconstruct
    if (sessionId) {
      await flushText();
      this.logToolUseAndResult(sessionId, toolId, toolName, args, resultContent, executionError !== undefined);
    }

    yield {
      type: 'tool_call',
      toolCall: {
        id: toolId,
        name: toolName,
        arguments: args,
        ...(executionResult !== undefined ? { result: executionResult } : {})
      }
    };

    result.toolCalls.push({ id: toolId, name: toolName, argumentsJson, resultContent });
  }

  private logToolUseAndResult(
    sessionId: string,
    toolId: string,
    toolName: string,
    input: any,
    resultContent: string,
    isError: boolean,
  ): void {
    this.logAgentMessage(sessionId, this.logSource, 'output', JSON.stringify({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: toolId,
          name: toolName,
          input
        }]
      }
    }));
    this.logAgentMessage(sessionId, this.logSource, 'output', JSON.stringify({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: toolId,
          content: resultContent,
          is_error: isError
        }]
      }
    }));
  }

  abort(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  getCapabilities(): ProviderCapabilities {
    return {
      streaming: true,
      tools: true,  // LMStudio supports native OpenAI-style function calling
      mcpSupport: false,
      edits: true,  // Enable edits through native tool support
      resumeSession: false,
      supportsFileTools: false  // Files should be attached to messages, not accessed via tools
    };
  }

  getAgentCapabilities(): AgentCapabilities {
    return BUILTIN_AGENT_CAPABILITIES.lmstudio;
  }

  destroy(): void {
    this.abort();
  }

  protected buildSystemPrompt(documentContext?: DocumentContext): string {
    // The base prompt now includes all tool usage instructions
    return super.buildSystemPrompt(documentContext);
  }

  /**
   * Get available models from LMStudio.
   *
   * The catalog keeps the last list that the server reported, under the base
   * URL. A server that cannot be reached leaves that list in use. With no saved
   * list, the result is the default list (empty).
   */
  static async getModels(baseUrl: string = LMSTUDIO_DEFAULT_BASE_URL): Promise<AIModel[]> {
    const { state } = await runDetection({
      provider: 'lmstudio',
      scope: baseUrl,
      getCacheKey: () => baseUrl,
      detect: () => LMStudioProvider.listServerModels(baseUrl),
    });
    return LMStudioProvider.modelsFromList(state.models);
  }

  /**
   * The models that are known without a call: the saved list of the shared catalog,
   * else the default list. It asks no server and waits for nothing. The read of a
   * message uses it, because a message must not wait for LM Studio.
   */
  static getKnownModels(): AIModel[] {
    return LMStudioProvider.modelsFromList(getCatalogState('lmstudio').models);
  }

  /** The rows of a saved list, or the default list while no list is saved. */
  private static modelsFromList(models: DetectedModelRecord[] | null): AIModel[] {
    if (!models) return LMStudioProvider.getDefaultModels();
    return models.map((record) => ({
      id: record.rowId,
      name: record.displayName,
      provider: 'lmstudio' as const,
      maxTokens: LISTED_MODEL_MAX_TOKENS,
      ...(record.contextWindow !== undefined && { contextWindow: record.contextWindow }),
    }));
  }

  /** The models that the server at `baseUrl` lists, in the order of their ids. Throws `ModelDetectionError`. */
  private static async listServerModels(baseUrl: string): Promise<DetectedModelRecord[]> {
    const signal = AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS);
    let body: unknown;
    let sizes: Map<string, number>;
    try {
      const listRequest = fetch(`${baseUrl}/v1/models`, { signal });
      const sizeRequest = LMStudioProvider.readLoadedContextSizes(baseUrl, signal);
      const response = await listRequest;
      if (!response.ok) {
        throw new ModelDetectionError('check-failed', `LM Studio returned ${response.status}`);
      }
      body = await response.json();
      sizes = await sizeRequest;
    } catch (error) {
      throw explainModelListFetchError(error, 'LM Studio', MODEL_LIST_TIMEOUT_MS);
    }
    const data = (body as { data?: unknown } | null)?.data;
    if (!Array.isArray(data)) throw unreadableModelList('LM Studio');
    const ids = data.map((entry) => entry?.id).filter((id): id is string => typeof id === 'string' && id.length > 0);
    return inRowIdOrder(ids.map((id) => ({
      rowId: ModelIdentifier.create('lmstudio', id).combined,
      model: id,
      displayName: LMStudioProvider.formatModelName(id),
      contextWindow: sizes.get(id),
    })));
  }

  /**
   * The context size that each loaded model runs with, by the ids that `/v1/models` can
   * list: the loaded copy's id and the model's key. Only LM Studio's own API reports it
   * (0.4.0 and newer). A model that is not loaded has no entry: its size is set when it
   * loads, and can be far below its maximum. Never throws; without an answer it is empty.
   */
  private static async readLoadedContextSizes(baseUrl: string, signal: AbortSignal): Promise<Map<string, number>> {
    const sizes = new Map<string, number>();
    try {
      const response = await fetch(`${baseUrl}/api/v1/models`, { signal });
      if (!response.ok) return sizes;
      const { models } = await response.json();
      for (const model of models) {
        for (const instance of model?.loaded_instances ?? []) {
          const size = instance?.config?.context_length;
          if (typeof size !== 'number' || size <= 0) continue;
          sizes.set(instance.id, size);
          if (!sizes.has(model.key)) sizes.set(model.key, size);
        }
      }
    } catch {
      // The sizes are extra. The model list works without them.
    }
    return sizes;
  }

  /**
   * Get default models
   */
  static getDefaultModels(): AIModel[] {
    return [];
  }

  /**
   * Get default model
   */
  static getDefaultModel(): string {
    return this.DEFAULT_MODEL;
  }

  /**
   * Format model name for display
   */
  private static formatModelName(modelId: string): string {
    return modelId
      .replace(/-GGUF$/i, '')
      .replace(/-Q[0-9]_K_[A-Z]/i, '')
      .replace(/[-_]/g, ' ')
      .replace(/\b\w/g, l => l.toUpperCase());
  }
}
