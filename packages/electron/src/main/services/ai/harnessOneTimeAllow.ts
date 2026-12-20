import { createHash, randomUUID } from 'node:crypto';
import stringify from 'safe-stable-stringify';
import { ProviderFactory } from '@nimbalyst/runtime/ai/server';
import type { AIProviderType } from '@nimbalyst/runtime/ai/server/types';
import type { ToolPermissionProvider } from '@nimbalyst/runtime/ai/server/AIProvider';
import type { HarnessDecision } from '@nimbalyst/runtime/ai/server/harness';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import type { ToolCall } from '@nimbalyst/extension-sdk/harness';

/** How long a person's one-time approval stays good: 10 minutes. */
const ONE_TIME_ALLOW_MS = 10 * 60_000;

/** Approvals waiting to be used. The key is `sessionId:inputHash`; the value is the expiry time. */
const oneTimeAllows = new Map<string, number>();
const pendingApprovals = new Map<string, Set<AbortController>>();

export function invalidateHarnessApprovals(id: string): void {
  for (const key of oneTimeAllows.keys()) if (key.startsWith(id + ':')) oneTimeAllows.delete(key);
  for (const controller of pendingApprovals.get(id) ?? []) controller.abort();
}

/**
 * Makes a short fingerprint of a tool call. Two calls get the same fingerprint when they
 * name the same tool and carry the same input, whatever the order of the input's keys.
 * The working folder is part of it.
 *
 * Args:
 *     call::ToolCall
 *         The tool call to fingerprint.
 *
 * Returns:
 *     string
 *         A SHA-256 hash in hex.
 */
export function harnessInputHash(call: ToolCall): string {
  const text = stringify({ tool: call.tool, input: call.input, cwd: call.cwd }) ?? '';
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Remembers that a person approved one call. The approval works once and ends after
 * 10 minutes.
 *
 * Args:
 *     sessionId::string
 *         The session the call belongs to.
 *     inputHash::string
 *         The fingerprint from `harnessInputHash`.
 *
 * Returns:
 *     void
 */
export function recordOneTimeAllow(sessionId: string, inputHash: string): void {
  oneTimeAllows.set(`${sessionId}:${inputHash}`, Date.now() + ONE_TIME_ALLOW_MS);
}

/**
 * Uses up a person's approval, if one is waiting for this call. A second ask for the
 * same call gets `false`, because the first ask used the approval.
 *
 * Args:
 *     sessionId::string
 *         The session the call belongs to.
 *     inputHash::string
 *         The fingerprint from `harnessInputHash`.
 *
 * Returns:
 *     boolean
 *         `true` when a live approval existed (it is now gone), else `false`. An
 *         approval older than 10 minutes counts as missing.
 */
export function takeOneTimeAllow(sessionId: string, inputHash: string): boolean {
  const key = `${sessionId}:${inputHash}`;
  const expiresAt = oneTimeAllows.get(key);
  oneTimeAllows.delete(key);
  return expiresAt !== undefined && expiresAt >= Date.now();
}

/**
 * Asks a person to approve a call that the harness marked "ask". The prompt shows in the
 * session like any permission prompt. The function returns at once and does not wait for
 * the answer. When the person approves, the same call may pass once (see `takeOneTimeAllow`).
 * A denial, a closed prompt or a missing provider leaves the call denied.
 *
 * Args:
 *     sessionId::string
 *         The Nimbalyst session that made the call.
 *     call::ToolCall
 *         The call that waits for a person.
 *     decision::HarnessDecision
 *         The harness result. Its reason text is shown in the prompt.
 *
 * Returns:
 *     void
 */
export function requestHarnessApproval(sessionId: string, call: ToolCall, decision: HarnessDecision): void {
  const pending = pendingApprovals.get(sessionId) ?? new Set<AbortController>();
  const controller = new AbortController();
  pending.add(controller);
  pendingApprovals.set(sessionId, pending);
  void askAndRecord(sessionId, call, decision, controller.signal)
    .finally(() => {
      pending.delete(controller);
      if (!pending.size) pendingApprovals.delete(sessionId);
    })
    .catch((error) => {
      console.error('[harness] approval request failed; the call stays denied', { sessionId, error });
    });
}

/**
 * Opens the prompt and records the one-time allow when the answer is "allow".
 *
 * Args:
 *     sessionId::string
 *         The Nimbalyst session that made the call.
 *     call::ToolCall
 *         The call that waits for a person.
 *     decision::HarnessDecision
 *         The harness result.
 *
 * Returns:
 *     Promise<void>
 *         Resolves when the person has answered. Rejects when the prompt cannot open.
 */
async function askAndRecord(sessionId: string, call: ToolCall, decision: HarnessDecision, signal: AbortSignal): Promise<void> {
  const session = await AISessionsRepository.get(sessionId);
  if (!session) throw new Error(`Session not found: ${sessionId}`);
  const provider = ProviderFactory.getProvider(session.provider as AIProviderType, sessionId);
  const service = (provider as Partial<ToolPermissionProvider> | null)?.getToolPermissionService?.();
  if (!service) throw new Error(`No permission service for provider: ${session.provider}`);

  const workspacePath = session.workspacePath ?? call.cwd;
  const reason = decision.kind === 'no-decision' ? '' : decision.reason;
  const answer = await service.requestToolPermission({
    requestId: randomUUID(),
    sessionId,
    workspacePath,
    permissionsPath: session.worktreeProjectPath || workspacePath,
    toolName: call.tool,
    toolInput: call.input,
    pattern: call.tool,
    patternDisplayName: call.tool,
    toolDescription: reason || call.tool,
    isDestructive: false,
    signal,
    requiresUserDecision: 'harness-ask',
  });
  if (!signal.aborted && answer.decision === 'allow') recordOneTimeAllow(sessionId, harnessInputHash(call));
}
