import type { PermissionDecision } from '../providers/ProviderPermissionMixin';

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
 * CLI's `decision_reason_type` as `decisionReasonType`; Nimbalyst's own hooks never ask, so
 * 'hook' always means a user-configured hook.
 */
export function isHookAsk(options: { decisionReasonType?: string } | undefined): boolean {
  return options?.decisionReasonType === 'hook';
}

/**
 * True when canUseTool runs for a harness "ask". Nimbalyst's own harness gate sets
 * `decisionReasonType` to 'harness-ask' on the options it forwards; the SDK never sends that value.
 * A harness ask is answered by a person every time, so every shortcut that skips a hook ask
 * skips a harness ask too.
 */
export function isHarnessAsk(options: { decisionReasonType?: string } | undefined): boolean {
  return options?.decisionReasonType === 'harness-ask';
}

/**
 * True when only a person may answer the call: a PreToolUse hook "ask" or a harness "ask".
 * No saved approval, trust mode or tool shortcut settles it.
 */
export function needsPersonAnswer(options: { decisionReasonType?: string } | undefined): boolean {
  return isHookAsk(options) || isHarnessAsk(options);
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
