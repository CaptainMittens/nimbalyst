import type { McpAppActionPipe } from './mcpAppActions';
import type { BuildSdkOptionsResult } from './sdkOptionsBuilder';
import { startIdleClaudeQuery } from './idleClaudeQuery';

export { CLAUDE_QUERY_EXIT_GRACE_MS } from './idleClaudeQuery';

/** The empty stream keeps stdin open for control requests without starting a turn. */
export async function openMcpAppControlQuery({ options, promptInput, promptController }: BuildSdkOptionsResult, signal: AbortSignal,
  attach: (close: () => Promise<void>) => void): Promise<McpAppActionPipe> {
  signal.throwIfAborted();
  if (!options.resume) throw new Error('This Claude Code session has no conversation to resume');
  const idle = startIdleClaudeQuery({ options, promptInput, promptController, closeReason: 'mcp-app-control-close', signal });
  attach(idle.close);
  const initialized = await idle.sdk.initializationResult() as { capabilities?: unknown };
  signal.throwIfAborted();
  const capabilities = Array.isArray(initialized.capabilities)
    ? initialized.capabilities.filter((value): value is string => typeof value === 'string') : [];
  return { query: idle.sdk, capabilities, ended: idle.ended };
}
