/**
 * The provider allow-list for harnesses.
 *
 * A harness only works on a provider that has a harness adapter. This module holds the
 * list of those providers and refuses a session that has a harness on any other provider.
 */
import type { HarnessStack } from './harnessStack';

/**
 * The provider ids that have a harness adapter. Each later task that adds an adapter
 * adds one id here. The voice id `openai-realtime` is not a provider id in the runtime,
 * so it is never on this list. `openai-codex` is on the list for the app-server transport,
 * which runs the hook script. The id has no transport part, so this check cannot tell the
 * old `sdk` transport apart. `opencode` is on the list because its harness plugin calls the
 * Nimbalyst endpoint before each tool call.
 */
export const HARNESS_SUPPORTED_PROVIDERS: readonly string[] = ['claude-code', 'openai-codex', 'opencode'];

/** Providers that run no agent and no tool calls, so a harness has nothing to block there. */
const NO_TOOL_PROVIDERS: readonly string[] = ['system'];

/** The error for a harness on a provider that has no harness adapter. */
export class HarnessUnsupportedError extends Error {
  /** The provider id that was refused. */
  readonly provider: string;

  /**
   * Args:
   *     provider::string
   *         The provider id that has no harness adapter.
   */
  constructor(provider: string) {
    super(`This provider does not support a harness yet: ${provider}`);
    this.name = 'HarnessUnsupportedError';
    this.provider = provider;
  }
}

/**
 * Refuses a session that has a harness on a provider with no harness adapter.
 * A stack with no layers never throws, because that session has no harness.
 *
 * Args:
 *     provider::string
 *         The provider id of the session. This is plain text, not a fixed list,
 *         because the voice id `openai-realtime` is also checked here.
 *     stack::HarnessStack
 *         The harness stack of the session.
 *
 * Throws:
 *     HarnessUnsupportedError
 *         When the stack has at least one layer and the provider is not on the list.
 *         The provider `system` (the blitz parent row, no tools) never throws.
 */
export function assertHarnessSupported(provider: string, stack: HarnessStack): void {
  if (stack.layers.length === 0) return;
  if (NO_TOOL_PROVIDERS.includes(provider)) return;
  if (!HARNESS_SUPPORTED_PROVIDERS.includes(provider)) {
    throw new HarnessUnsupportedError(provider);
  }
}
