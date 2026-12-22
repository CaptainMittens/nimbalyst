import type { CallToolRequest } from '@modelcontextprotocol/server';
import { OPENCODE_SESSION_ARGUMENT } from '@nimbalyst/runtime/ai/server/harness/openCodeHarnessHostTypes';

/**
 * Finds the Nimbalyst session that owns an OpenCode session, or null when none does.
 */
export type OpenCodeSessionResolver = (openCodeSessionId: string) => Promise<string | null>;

/** The lookup of the harness host. `null` until the app sets it. */
let resolveSession: OpenCodeSessionResolver | null = null;

/**
 * Sets the lookup from an OpenCode session to the Nimbalyst session that owns it.
 *
 * Args:
 *   resolver::OpenCodeSessionResolver | null
 *     The lookup of the harness host, or null to remove it.
 */
export function setOpenCodeSessionResolver(resolver: OpenCodeSessionResolver | null): void {
  resolveSession = resolver;
}

/**
 * Find the session that a tool call belongs to, and take the hidden argument out of the call.
 *
 * OpenCode shares one connection between all chats of a folder, so the session of the
 * connection can be a different chat than the one that calls.
 *
 * Args:
 *   request::CallToolRequest
 *     The tool call as it arrived.
 *   connectionSessionId::string | undefined
 *     The session that opened the connection.
 *
 * Returns:
 *   Promise<{ request: CallToolRequest; sessionId: string | undefined }>
 *     The call without the hidden argument, and its session. The session is the one of the
 *     connection when the call names no OpenCode session, or one that nobody owns.
 */
export async function takeOpenCodeCallSession(
  request: CallToolRequest,
  connectionSessionId: string | undefined,
): Promise<{ request: CallToolRequest; sessionId: string | undefined }> {
  const args = request.params.arguments;
  if (!args || !Object.hasOwn(args, OPENCODE_SESSION_ARGUMENT)) return { request, sessionId: connectionSessionId };
  const { [OPENCODE_SESSION_ARGUMENT]: openCodeSessionId, ...rest } = args;
  const owner = typeof openCodeSessionId === 'string' ? await resolveSession?.(openCodeSessionId) : null;
  return {
    request: { ...request, params: { ...request.params, arguments: rest } },
    sessionId: owner ?? connectionSessionId,
  };
}
