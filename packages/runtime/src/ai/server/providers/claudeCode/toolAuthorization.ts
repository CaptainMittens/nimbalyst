import { getPatternDisplayName } from '../../types';
import { buildToolDescription, generateToolPattern, getCommandDescription } from '../../permissions/toolPermissionHelpers';
import { constrainPermissionResponse, isHookAsk, needsPersonAnswer, MCP_APP_CONTROL_PERMISSION_PREFIX, permissionPromptHints, type PermissionPromptHints, type UserDecisionRequirement } from '../../permissions/permissionPromptPolicy';
import { createPermissionExpiredMessage, permissionExpiryReason } from '../../permissions/permissionExpiry';
import { hasShellChainingOperators, splitOnShellOperators, stripHeredocs } from '../../permissions/BashCommandAnalyzer';

export type ToolAuthorizationDecision = {
  behavior: 'allow' | 'deny';
  updatedInput?: any;
  message?: string;
};

export interface ToolPermissionOptions extends PermissionPromptHints {
  signal: AbortSignal;
  suggestions?: any[];
  toolUseID?: string;
  /**
   * The SDK's reason this call reached canUseTool; 'hook' means a PreToolUse hook returned "ask".
   * A harness ask also arrives as 'hook'. The handler finds it by asking the harness gate again
   * and passes `requiresUserDecision: 'harness-ask'`; nothing here carries a 'harness-ask' marker.
   */
  decisionReasonType?: string;
}

interface ServicePermissionDeps {
  logSecurity: (message: string, data?: Record<string, unknown>) => void;
  logAgentMessage: (sessionId: string, content: string) => Promise<void>;
  requestToolPermission: (options: PermissionPromptHints & {
    requestId: string;
    sessionId: string;
    workspacePath: string;
    permissionsPath: string;
    toolName: string;
    toolInput: any;
    pattern: string;
    patternDisplayName: string;
    toolDescription: string;
    isDestructive: boolean;
    warnings?: string[];
    signal: AbortSignal;
    teammateName?: string;
    requiresUserDecision?: UserDecisionRequirement;
  }) => Promise<{ decision: 'allow' | 'deny' }>;
}

interface ServicePermissionParams {
  toolName: string;
  input: any;
  options: ToolPermissionOptions;
  sessionId: string;
  workspacePath: string;
  permissionsPath: string | undefined;
  teammateName: string | undefined;
  warnings?: string[];
  /**
   * Why a person must answer this call, or undefined for a normal prompt. 'escalated': Auto mode
   * escalated it (classifier or a hook "ask"), so the bypass-all shortcut is skipped. 'harness-ask':
   * the harness gate asked, so only a person answers and "Always allow" is off.
   */
  requiresUserDecision?: UserDecisionRequirement;
  controlOnly?: boolean;
}

export const COMPOUND_PART_WARNING = 'This is part of a compound command - each part is checked separately';

interface CompoundBashDeps {
  /** True when the sub-command's pattern is approved this session or in settings */
  isPartPreApproved: (pattern: string) => Promise<boolean>;
  /** Run the normal permission prompt for one sub-command */
  authorizePart: (partInput: any, warnings: string[]) => Promise<ToolAuthorizationDecision>;
  logSecurity: (message: string, data?: Record<string, unknown>) => void;
}

/**
 * Build the pre-approval check for compound sub-commands. Session approvals
 * live in more than one place: the fallback prompt records them on the
 * provider, ToolPermissionService records them on itself. Both must count,
 * or a part approved for the session prompts again on the next command.
 */
export function createCompoundPartPreApprovalCheck(
  getSessionApprovedPatternSets: () => Array<Set<string> | undefined>,
  settingsChecker: ((workspacePath: string, pattern: string) => Promise<boolean>) | undefined,
  workspacePath: string | undefined
): (pattern: string) => Promise<boolean> {
  return async (pattern) =>
    getSessionApprovedPatternSets().some(set => set?.has(pattern)) ||
    (!!workspacePath && !!settingsChecker && await settingsChecker(workspacePath, pattern));
}

/**
 * Authorize a compound Bash command (&&, ||, ;) one sub-command at a time.
 *
 * This runs from canUseTool, which the SDK calls only after it has combined
 * every PreToolUse hook's decision and applied its own allow rules (which
 * already match each sub-command independently). A command that a user's
 * PreToolUse hook allowed therefore never gets here. It used to run inside
 * Nimbalyst's own PreToolUse hook, where it prompted in parallel with, and
 * regardless of, the user's hooks.
 *
 * Sub-commands approved this session or in settings pass silently; each
 * remaining one gets its own prompt, so "Session"/"Always" save a rule for
 * that sub-command rather than for the whole compound string.
 *
 * Returns null when the command is not compound, when it has a newline
 * outside a heredoc (shell-quote reads newlines as whitespace, so splitting
 * would glue two commands together), or when a PreToolUse hook or the harness gate
 * asked about it (the ask covers the whole command, and parts approved earlier must
 * not answer it, #1741); the caller then prompts for the whole command.
 *
 * `requiresUserDecision` is 'harness-ask' when the harness gate asked; it is the same value
 * the permission service later stores as the reason of the waiting prompt.
 */
export async function authorizeCompoundBashCommand(
  deps: CompoundBashDeps,
  input: any,
  options?: { decisionReasonType?: string },
  requiresUserDecision?: UserDecisionRequirement
): Promise<ToolAuthorizationDecision | null> {
  const command = typeof input?.command === 'string' ? input.command : '';
  if (!hasShellChainingOperators(command) || needsPersonAnswer(options, requiresUserDecision)) {
    return null;
  }
  if (stripHeredocs(command).trim().includes('\n')) {
    deps.logSecurity('[canUseTool] Multi-line compound command, prompting for the whole command');
    return null;
  }

  for (const subCommand of splitOnShellOperators(command)) {
    const pattern = generateToolPattern('Bash', { command: subCommand });
    if (await deps.isPartPreApproved(pattern)) {
      deps.logSecurity('[canUseTool] Compound sub-command already approved:', { subCommand: subCommand.slice(0, 50), pattern });
      continue;
    }

    deps.logSecurity('[canUseTool] Compound sub-command needs approval:', { subCommand: subCommand.slice(0, 50), pattern });
    const decision = await deps.authorizePart({ ...input, command: subCommand }, [COMPOUND_PART_WARNING]);
    if (decision.behavior !== 'allow') {
      return {
        behavior: 'deny',
        message: decision.message || `Command denied: ${subCommand.slice(0, 50)}`
      };
    }
  }

  return { behavior: 'allow', updatedInput: input };
}

/** The facts about one tool call that the permission card and the service request both carry. */
interface PermissionCall {
  requestId: string;
  pattern: string;
  patternDisplayName: string;
  toolDescription: string;
  isDestructive: boolean;
}

/**
 * Decide why a person must answer a call.
 *
 * @param options - The SDK options of the call. `decisionReasonType` 'hook' means a PreToolUse hook asked.
 * @param requiresUserDecision - The reason the caller passed in ('harness-ask' from the harness gate,
 *   'escalated' from Auto mode), or undefined.
 * @returns 'harness-ask' when the harness gate asked, else 'hook-ask' when a hook asked, else the
 *   caller's reason. A harness ask outranks a hook ask, and a hook ask outranks an escalation.
 */
function resolveUserDecision(
  options: ToolPermissionOptions,
  requiresUserDecision: UserDecisionRequirement | undefined
): UserDecisionRequirement | undefined {
  if (requiresUserDecision === 'harness-ask') return 'harness-ask';
  return isHookAsk(options) ? 'hook-ask' : requiresUserDecision;
}

/** Write the permission card (the "ToolPermission" tool-use row) into the session transcript. */
async function postPermissionCard(
  deps: ServicePermissionDeps,
  params: ServicePermissionParams,
  call: PermissionCall,
  hints: PermissionPromptHints
): Promise<void> {
  const { toolName, input, sessionId, workspacePath, teammateName, warnings = [] } = params;
  await deps.logAgentMessage(
    sessionId,
    JSON.stringify({
      type: 'nimbalyst_tool_use',
      id: call.requestId,
      name: 'ToolPermission',
      input: {
        ...hints,
        requestId: call.requestId,
        toolName,
        rawCommand: toolName === 'Bash' ? input?.command || '' : call.toolDescription,
        description: getCommandDescription(toolName, input),
        pattern: call.pattern,
        patternDisplayName: call.patternDisplayName,
        isDestructive: call.isDestructive,
        warnings,
        workspacePath,
        ...(teammateName && { teammateName }),
      }
    })
  );
}

/**
 * Ask the permission service and wait for the person.
 *
 * @returns The service answer, allow or deny.
 */
function requestFromService(
  deps: ServicePermissionDeps,
  params: ServicePermissionParams,
  call: PermissionCall,
  hints: PermissionPromptHints,
  userDecision: UserDecisionRequirement | undefined
) {
  const { toolName, input, options, sessionId, workspacePath, permissionsPath, teammateName, warnings = [] } = params;
  return deps.requestToolPermission({
    ...hints,
    requestId: call.requestId,
    sessionId,
    workspacePath,
    permissionsPath: permissionsPath || workspacePath,
    toolName,
    toolInput: input,
    pattern: call.pattern,
    patternDisplayName: call.patternDisplayName,
    toolDescription: call.toolDescription,
    isDestructive: call.isDestructive,
    warnings,
    signal: options.signal,
    teammateName,
    ...(userDecision && { requiresUserDecision: userDecision }),
  });
}

/**
 * Show the permission prompt through ToolPermissionService and wait for the answer.
 *
 * @param deps - Logging, the transcript writer and the service call.
 * @param params - The tool call and the prompt options. `params.requiresUserDecision` is
 *   'harness-ask' when the harness gate asked: the prompt then hides "Always allow" on the card and
 *   on the service request, and the service keeps the reason on the waiting prompt so only a
 *   person can answer it.
 * @returns Allow with the input, or deny with a message. It never throws; a failure gives deny.
 */
export async function handleToolPermissionWithService(
  deps: ServicePermissionDeps,
  params: ServicePermissionParams
): Promise<ToolAuthorizationDecision> {
  const { toolName, input, options, sessionId, requiresUserDecision } = params;

  // Set once the prompt card is in the transcript, so an expiry can close it.
  let loggedRequestId: string | undefined;
  try {
    const pattern = generateToolPattern(toolName, input);
    const call: PermissionCall = {
      requestId: `${params.controlOnly ? MCP_APP_CONTROL_PERMISSION_PREFIX : ''}tool-${sessionId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      pattern,
      patternDisplayName: getPatternDisplayName(pattern),
      toolDescription: buildToolDescription(toolName, input),
      isDestructive: ['Write', 'Edit', 'MultiEdit', 'Bash'].includes(toolName),
    };
    const userDecision = resolveUserDecision(options, requiresUserDecision);
    // A harness ask never offers "Always allow", on the transcript card and on the service prompt.
    const hints = permissionPromptHints(
      userDecision === 'harness-ask' ? { ...options, suppressAlwaysAllowRule: true } : options,
    );

    deps.logSecurity('[canUseTool] Requesting permission via ToolPermissionService:', {
      toolName,
      pattern,
      requestId: call.requestId,
    });

    await postPermissionCard(deps, params, call, hints);
    loggedRequestId = call.requestId;
    const response = await requestFromService(deps, params, call, hints, userDecision);

    if (response.decision === 'allow') {
      return { behavior: 'allow', updatedInput: input };
    }

    return {
      behavior: 'deny',
      message: 'Tool call denied by user'
    };
  } catch (error) {
    deps.logSecurity('[canUseTool] Permission request failed:', {
      toolName,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
    await persistExpiredPermission(deps, sessionId, loggedRequestId, error);
    return {
      behavior: 'deny',
      message: error instanceof Error ? error.message : 'Permission request cancelled'
    };
  }
}

interface PendingPermissionEntry {
  resolve: (response: { decision: 'allow' | 'deny'; scope: 'once' | 'session' | 'always' | 'always-all' }) => void;
  reject: (error: Error) => void;
  request: any;
}

interface FallbackPermissionDeps {
  permissions: {
    sessionApprovedPatterns: Set<string>;
    pendingToolPermissions: Map<string, PendingPermissionEntry>;
  };
  logSecurity: (message: string, data?: Record<string, unknown>) => void;
  logAgentMessage: (sessionId: string, content: string) => Promise<void>;
  emit: (event: 'toolPermission:pending' | 'toolPermission:resolved', payload: any) => void;
  pollForPermissionResponse: (sessionId: string, requestId: string, signal: AbortSignal) => Promise<void>;
  savePattern?: (workspacePath: string, pattern: string) => Promise<void>;
  logError: (message: string, error: unknown) => void;
}

interface FallbackPermissionParams {
  toolName: string;
  input: any;
  options: ToolPermissionOptions;
  sessionId: string | undefined;
  workspacePath: string | undefined;
  warnings?: string[];
  /** The session runs a harness. A harnessed session never uses this fallback prompt. */
  harnessed?: boolean;
  /** Why a person must answer this call, if known. 'hook-ask' and 'harness-ask' skip every saved approval. */
  requiresUserDecision?: UserDecisionRequirement;
  controlOnly?: boolean;
  beginApprovalWait?: () => (() => void) | undefined;
}

/**
 * Ask the user about a tool call through the provider's own prompt, used when the
 * permission service is not available.
 *
 * @param deps - The provider hooks this path uses (pending prompts, logging, events).
 * @param params - The tool call, the prompt options, and the session.
 *   `params.harnessed` is true when the session runs a harness.
 * @returns Allow or deny. A harnessed session always gets deny with rule id `harness:error`,
 *   because the fallback prompt cannot keep a harness "ask" human-only.
 */
export async function handleToolPermissionFallback(
  deps: FallbackPermissionDeps,
  params: FallbackPermissionParams
): Promise<ToolAuthorizationDecision> {
  const { toolName, input, options, sessionId, workspacePath, warnings = [], harnessed, requiresUserDecision } = params;

  if (harnessed) {
    deps.logSecurity('[canUseTool] Fallback prompt refused in a harnessed session:', { toolName });
    return {
      behavior: 'deny',
      message: 'Harness rule harness:error: the fallback prompt does not run in a harnessed session',
    };
  }

  const pattern = generateToolPattern(toolName, input);
  // A PreToolUse hook "ask" or a harness "ask" is answered by the user every time, never by a Session approval (#1741)
  const hookAsked = needsPersonAnswer(options, requiresUserDecision);
  if (!hookAsked && deps.permissions.sessionApprovedPatterns.has(pattern)) {
    deps.logSecurity('[canUseTool] Pattern already approved this session:', { pattern, toolName });
    return { behavior: 'allow', updatedInput: input };
  }
  if (!hookAsked && toolName === 'WebFetch' && deps.permissions.sessionApprovedPatterns.has('WebFetch')) {
    deps.logSecurity('[canUseTool] WebFetch wildcard approved this session:', { toolName });
    return { behavior: 'allow', updatedInput: input };
  }

  const requestId = `${params.controlOnly ? MCP_APP_CONTROL_PERMISSION_PREFIX : ''}tool-${sessionId || 'unknown'}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const toolDescription = buildToolDescription(toolName, input);
  const isDestructive = ['Write', 'Edit', 'MultiEdit', 'Bash'].includes(toolName);
  const rawCommand = toolName === 'Bash' ? input?.command || '' : toolDescription;
  const patternDisplay = getPatternDisplayName(pattern);

  deps.logSecurity('[canUseTool] Showing permission prompt (fallback):', {
    toolName,
    toolDescription: toolDescription.slice(0, 100),
    requestId,
  });

  if (sessionId) {
    await deps.logAgentMessage(
      sessionId,
      JSON.stringify({
        type: 'nimbalyst_tool_use',
        id: requestId,
        name: 'ToolPermission',
        input: {
          ...permissionPromptHints(options),
          requestId,
          toolName,
          rawCommand,
          description: getCommandDescription(toolName, input),
          pattern,
          patternDisplayName: patternDisplay,
          isDestructive,
          warnings,
          workspacePath,
        }
      })
    );
  }

  const request = {
    ...permissionPromptHints(options),
    id: requestId,
    toolName,
    rawCommand,
    actionsNeedingApproval: [{
      action: {
        pattern,
        displayName: toolDescription,
        command: toolName === 'Bash' ? input?.command || '' : '',
        isDestructive,
        referencedPaths: [],
        hasRedirection: false,
      },
      decision: 'ask' as const,
      reason: 'Tool requires user approval',
      isDestructive,
      isRisky: toolName === 'Bash',
      warnings,
      outsidePaths: [],
      sensitivePaths: [],
    }],
    hasDestructiveActions: isDestructive,
    createdAt: Date.now(),
  };

  const responsePromise = new Promise<{ decision: 'allow' | 'deny'; scope: 'once' | 'session' | 'always' | 'always-all' }>((resolve, reject) => {
    deps.permissions.pendingToolPermissions.set(requestId, {
      resolve,
      reject,
      request
    });

    if (options.signal) {
      options.signal.addEventListener('abort', () => {
        deps.permissions.pendingToolPermissions.delete(requestId);
        reject(new Error('Request aborted'));
      }, { once: true });
    }
  });

  if (sessionId) {
    deps.pollForPermissionResponse(sessionId, requestId, options.signal).catch(() => {});
  }

  const endApprovalWait = params.beginApprovalWait?.();
  deps.emit('toolPermission:pending', {
    requestId,
    sessionId,
    workspacePath,
    request,
    timestamp: Date.now()
  });

  try {
    const response = constrainPermissionResponse(await responsePromise.finally(endApprovalWait), options);

    deps.logSecurity('[canUseTool] User response received (fallback):', {
      toolName,
      decision: response.decision,
      scope: response.scope,
    });

    const isCompoundCommand = pattern.startsWith('Bash:compound:');
    if (response.decision === 'allow' && response.scope !== 'once' && !isCompoundCommand) {
      if (response.scope === 'always-all' && toolName === 'WebFetch') {
        deps.permissions.sessionApprovedPatterns.add('WebFetch');
        deps.logSecurity('[canUseTool] Added wildcard pattern to session cache:', { pattern: 'WebFetch', scope: response.scope });
      } else {
        deps.permissions.sessionApprovedPatterns.add(pattern);
        deps.logSecurity('[canUseTool] Added pattern to session cache:', { pattern, scope: response.scope });
      }
    }

    if (response.decision === 'allow' && (response.scope === 'always' || response.scope === 'always-all') && workspacePath && !isCompoundCommand) {
      if (deps.savePattern) {
        try {
          const patternToSave = (response.scope === 'always-all' && toolName === 'WebFetch') ? 'WebFetch' : pattern;
          await deps.savePattern(workspacePath, patternToSave);
          deps.logSecurity('[canUseTool] Saved pattern to Claude settings:', { pattern: patternToSave });
        } catch (saveError) {
          deps.logError('[CLAUDE-CODE] Failed to save pattern:', saveError);
        }
      }
    }

    deps.emit('toolPermission:resolved', {
      requestId,
      sessionId,
      response,
      timestamp: Date.now()
    });

    if (response.decision === 'allow') {
      return { behavior: 'allow', updatedInput: input };
    }

    return {
      behavior: 'deny',
      message: 'Tool call denied by user'
    };
  } catch (error) {
    deps.emit('toolPermission:resolved', {
      requestId,
      sessionId,
      response: { decision: 'deny', scope: 'once' },
      timestamp: Date.now()
    });
    deps.logSecurity('[canUseTool] Permission request failed (fallback):', {
      toolName,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
    await persistExpiredPermission(deps, sessionId, sessionId ? requestId : undefined, error);
    return {
      behavior: 'deny',
      message: error instanceof Error ? error.message : 'Permission request cancelled'
    };
  }
}

/**
 * Close the prompt card of a request that timed out or whose turn was aborted
 * with a terminal "expired" result, so after reload or resume it is not shown
 * as answerable and does not count as pending (#1987). Best effort: the tool
 * call is already denied either way.
 */
async function persistExpiredPermission(
  deps: { logAgentMessage: (sessionId: string, content: string) => Promise<void>; logSecurity: (message: string, data?: Record<string, unknown>) => void },
  sessionId: string | undefined,
  requestId: string | undefined,
  error: unknown,
): Promise<void> {
  const reason = permissionExpiryReason(error);
  if (!sessionId || !requestId || !reason) return;
  try {
    await deps.logAgentMessage(sessionId, createPermissionExpiredMessage(requestId, reason));
  } catch (persistError) {
    deps.logSecurity('[canUseTool] Failed to persist expired permission result:', {
      requestId,
      error: persistError instanceof Error ? persistError.message : 'Unknown error',
    });
  }
}
