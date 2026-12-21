import { query, type Options, type Query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { trackClaudeQueryProcess } from './claudeQueryProcess';
import type { BuildSdkOptionsResult, PromptStreamController } from './sdkOptionsBuilder';

/** How long a closing query waits for its Claude Code process to exit before it kills the process. */
export const CLAUDE_QUERY_EXIT_GRACE_MS = 500;

export interface IdleClaudeQueryInput {
  /** The SDK options. This module sets `persistSession` and `spawnClaudeCodeProcess` itself. */
  options: Options;
  /** A stream that yields no message. It keeps stdin open for control requests without starting a turn. */
  promptInput: BuildSdkOptionsResult['promptInput'];
  promptController: PromptStreamController;
  /** The reason that the prompt stream gets when `close()` ends it. */
  closeReason: string;
  signal?: AbortSignal;
}

export interface IdleClaudeQuery {
  sdk: Query;
  /** Ends the prompt stream, waits for the process to exit (it kills the process after the grace period), then closes the SDK query. */
  close(): Promise<void>;
  /** Settles when the Claude Code process has exited. */
  ended: Promise<void>;
}

/**
 * Starts a Claude Code query that sends no prompt. The caller reads what Claude
 * Code reports, or sends control requests, and no turn starts. It returns at
 * once, before the SDK has finished its start-up: the caller waits for
 * `sdk.initializationResult()` itself.
 */
export function startIdleClaudeQuery({ options, promptInput, promptController, closeReason, signal }: IdleClaudeQueryInput): IdleClaudeQuery {
  const tracked = trackClaudeQueryProcess(options.stderr, signal);
  // The options builder has its own message type, looser than the SDK's. This stream sends no message.
  const sdk = query({ prompt: promptInput as AsyncIterable<SDKUserMessage>, options: {
    ...options,
    persistSession: false,
    spawnClaudeCodeProcess: tracked.spawnProcess,
  } });
  // The SDK owns the permission/control replies. Drain its iterator without
  // publishing any events or writing to the agent transcript.
  void (async () => {
    try { for await (const _frame of sdk) { /* control-only */ } }
    catch { /* initialization and control requests report their own errors */ }
  })();
  return {
    sdk,
    ended: tracked.exited,
    close: async () => {
      promptController.end(closeReason);
      try { await tracked.finish(CLAUDE_QUERY_EXIT_GRACE_MS); }
      finally { sdk.close(); }
    },
  };
}
