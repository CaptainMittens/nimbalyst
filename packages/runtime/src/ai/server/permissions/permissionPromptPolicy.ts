import type { PermissionDecision } from '../providers/ProviderPermissionMixin';

export const MCP_APP_CONTROL_PERMISSION_PREFIX = 'app-control-';

export interface PermissionPromptHints {
  /** Start on decline rather than a one-keystroke approval. */
  defaultToNo?: boolean;
  /** A reusable rule would authorize more than this particular request. */
  suppressAlwaysAllowRule?: boolean;
}

export function permissionPromptHints(options: PermissionPromptHints): PermissionPromptHints {
  return {
    ...(options.defaultToNo && { defaultToNo: true }),
    ...(options.suppressAlwaysAllowRule && { suppressAlwaysAllowRule: true }),
  };
}

/**
 * Why a permission request must be answered by the user:
 * - 'escalated': Agent-verified mode escalated the call, so bypass-all must not auto-approve it (#1740).
 * - 'hook-ask': a PreToolUse hook returned "ask". Nothing remembered answers it: not a Session
 *   or Always approval, not a mode shortcut (#1741).
 * - 'harness-ask': a harness rule said "ask". Only a person can answer it. A saved approval,
 *   allow-all, and any row an agent can write never answer it, and a person's "always" is
 *   stored as "once".
 */
export type UserDecisionRequirement = 'escalated' | 'hook-ask' | 'harness-ask';

/**
 * True when canUseTool runs because a PreToolUse hook returned "ask". The SDK forwards the
 * CLI's `decision_reason_type` as `decisionReasonType`. The value 'hook' covers a user-configured
 * hook and the harness ask of Nimbalyst's own hook; the canUseTool handler tells the harness ask
 * apart by asking the gate again (see `needsPersonAnswer`).
 */
export function isHookAsk(options: { decisionReasonType?: string } | undefined): boolean {
  return options?.decisionReasonType === 'hook';
}

/**
 * True when only a person may answer the call: a PreToolUse hook "ask" or a harness "ask".
 * No saved approval, trust mode or tool shortcut settles it.
 *
 * A harness ask never shows up in the SDK options. The canUseTool handler asks the harness gate
 * itself and passes the answer in as `requiresUserDecision` ('harness-ask'), the one value
 * every human-only rule reads.
 *
 * @param options - The SDK options of the call. `decisionReasonType` 'hook' means a PreToolUse hook asked.
 * @param requiresUserDecision - Why the caller says a person must answer, if it says so. Only
 *   'hook-ask' and 'harness-ask' count; 'escalated' does not stop a shortcut.
 * @returns True when no shortcut may answer the call.
 */
export function needsPersonAnswer(
  options: { decisionReasonType?: string } | undefined,
  requiresUserDecision?: UserDecisionRequirement,
): boolean {
  return isHookAsk(options) || requiresUserDecision === 'hook-ask' || requiresUserDecision === 'harness-ask';
}

/** Older/remote clients may still submit a reusable scope; enforce this at the host too. */
export function constrainPermissionResponse(response: PermissionDecision, hints: PermissionPromptHints): PermissionDecision {
  return hints.suppressAlwaysAllowRule && response.scope !== 'once'
    ? { ...response, scope: 'once' }
    : response;
}

/**
 * Read why a waiting prompt needs a person, from the prompt record a provider or the
 * permission service keeps while it waits.
 *
 * @param pending - The waiting prompt record (its `request` holds the reason), or undefined.
 * @returns The stored reason, or undefined for a normal prompt or an unknown record.
 */
export function pendingPromptReason(pending: { request?: unknown } | undefined): UserDecisionRequirement | undefined {
  const reason = (pending?.request as { requiresUserDecision?: unknown } | null | undefined)?.requiresUserDecision;
  return reason === 'escalated' || reason === 'hook-ask' || reason === 'harness-ask' ? reason : undefined;
}
