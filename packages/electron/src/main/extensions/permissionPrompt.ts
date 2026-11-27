/**
 * Permission Prompt Bridge
 *
 * The privileged host needs to *request* a first-use / re-prompt consent
 * decision from the user without owning the UI. The actual modal lives in
 * the renderer (Phase 4). This file defines:
 *
 *   - the shape of a pending prompt
 *   - a small in-process registry the host uses to enqueue requests
 *   - an interface the Phase 4 IPC layer implements to resolve them
 *
 * Decoupling lets the host write its own tests and unblocks the Phase 4
 * session: Phase 4 only has to implement `setPermissionPromptResolver` and
 * the corresponding IPC events.
 *
 * If no resolver has been registered when a prompt is raised, the prompt
 * defaults to "denied" - the host will refuse to start the module rather
 * than silently auto-approving. This matches the "user is the allow-list"
 * rule even when the UI is missing.
 */

import type { ExtensionPermissionId } from '@nimbalyst/extension-sdk';
import { logger } from '../utils/logger';

export type PermissionPromptScope = 'workspace' | 'global';

export type PermissionPromptKind =
  | { kind: 'first-use' }
  | {
      kind: 're-prompt-update';
      /** Newly declared permissions the user has never approved. */
      addedPermissions: ExtensionPermissionId[];
      /** Scopes that already have prior grants. */
      existingScopes: PermissionPromptScope[];
    };

export interface PermissionPromptRequest {
  /** Stable id the resolver echoes back on resolution. */
  id: string;
  extensionId: string;
  extensionName: string;
  moduleId: string;
  /** Verbatim, user-facing purpose string from the manifest. */
  purpose: string;
  /** All declared permissions for the module (re-prompt highlights `addedPermissions`). */
  declaredPermissions: ExtensionPermissionId[];
  /** Workspace path this prompt is bound to. */
  workspacePath: string;
  reason: PermissionPromptKind;
  raisedAt: number;
}

export type PermissionPromptResolution =
  | { decision: 'enable-workspace' }
  | { decision: 'enable-global' }
  | { decision: 'not-now' };

export type PermissionPromptResolver = (
  request: PermissionPromptRequest
) => Promise<PermissionPromptResolution>;

let resolver: PermissionPromptResolver | null = null;

/**
 * Phase 4 calls this once at startup to register the renderer-backed
 * resolver. Calling again replaces - useful for tests.
 */
export function setPermissionPromptResolver(
  next: PermissionPromptResolver | null
): void {
  resolver = next;
  logger.main.info(
    `[permissionPrompt] resolver ${next ? 'registered' : 'cleared'}`
  );
}

export function hasPermissionPromptResolver(): boolean {
  return resolver !== null;
}

/**
 * One open dialog for a module, plus the workspaces whose module start is
 * waiting on its answer.
 */
interface InFlightPrompt {
  /** Settles when the user answers the one open dialog. */
  promise: Promise<PermissionPromptResolution>;
  /** Workspace of the first requester. Only this workspace's dialog was raised for it. */
  workspacePath: string;
  /** Every workspace waiting on this dialog, the first requester included, in the order they asked. */
  waitingWorkspacePaths: Set<string>;
}

/**
 * In-flight prompts keyed by `extensionId::moduleId`. Consent to run a backend
 * module is a per-module trust decision, not a per-workspace one -- so when
 * several open workspaces try to start the same module at once (each
 * runStartAttempt raises its own request), they must share ONE dialog instead
 * of stacking a separate prompt per workspace.
 *
 * Every concurrent caller waits on the same dialog, and each one is recorded in
 * `waitingWorkspacePaths` so the IPC layer can show the dialog in any window
 * that hosts a waiting workspace (the dialog is first sent only to the windows
 * of the first requester's workspace; if nobody there answers it, every waiting
 * module stays off).
 *
 * How the shared answer is used:
 *   - `enable-global` and `not-now` apply to every waiter. A "not now" is not
 *     asked again once per workspace.
 *   - `enable-workspace` only enabled the FIRST requester's workspace. A waiter
 *     for a different workspace raises the prompt again; it becomes the next
 *     open dialog, or joins one that another waiter raised a moment earlier.
 *
 * The entry clears when the first dialog settles, so a later start can
 * re-prompt.
 */
const inFlightByModule = new Map<string, InFlightPrompt>();

function moduleConsentKey(request: PermissionPromptRequest): string {
  return `${request.extensionId}::${request.moduleId}`;
}

/**
 * List the workspaces whose module start is waiting on the open dialog for
 * this module, in the order they asked. Returns `[]` when no dialog is open.
 */
export function listWaitingWorkspacePaths(
  extensionId: string,
  moduleId: string
): string[] {
  const entry = inFlightByModule.get(`${extensionId}::${moduleId}`);
  return entry ? Array.from(entry.waitingWorkspacePaths) : [];
}

/**
 * Raise a permission prompt. Returns the user's decision.
 *
 * Concurrent prompts for the same (extension, module) coalesce onto a single
 * dialog -- N open workspaces do not produce N prompts. A coalesced waiter for
 * another workspace asks again only when the answer was "enable for this
 * workspace" (see the coalescing note above).
 *
 * `options.isAlreadyGranted` lets the caller say that this request's workspace
 * is already enabled by the time the shared dialog settles (for example the
 * user turned it on in Settings while the dialog was open). In that case a
 * coalesced waiter does not ask again and returns the shared answer.
 *
 * If no resolver is registered, returns `{ decision: 'not-now' }` immediately
 * and logs a warning. The host treats that as "do not start the module" -
 * the safe default when the consent UX isn't wired up.
 */
export async function raisePermissionPrompt(
  request: PermissionPromptRequest,
  options: { isAlreadyGranted?: () => Promise<boolean> | boolean } = {}
): Promise<PermissionPromptResolution> {
  if (!resolver) {
    logger.main.warn(
      `[permissionPrompt] No resolver registered; refusing ${request.extensionId}/${request.moduleId} (${request.reason.kind})`
    );
    return { decision: 'not-now' };
  }

  const key = moduleConsentKey(request);
  const existing = inFlightByModule.get(key);
  if (existing) {
    existing.waitingWorkspacePaths.add(request.workspacePath);
    logger.main.info(
      `[permissionPrompt] Coalescing prompt for ${key}; a dialog is already open (workspace ${request.workspacePath})`
    );
    const shared = await existing.promise;
    if (
      shared.decision === 'enable-workspace' &&
      request.workspacePath !== existing.workspacePath &&
      // The user may have enabled this workspace another way (Settings) while
      // the dialog was open. Then nothing is left to ask: return the shared answer.
      !(await options.isAlreadyGranted?.())
    ) {
      // That answer enabled the first requester's workspace only. Make sure the
      // settled entry is gone, then ask again for this workspace.
      if (inFlightByModule.get(key) === existing) inFlightByModule.delete(key);
      logger.main.info(
        `[permissionPrompt] Shared answer for ${key} enabled only ${existing.workspacePath}; asking again for ${request.workspacePath}`
      );
      return raisePermissionPrompt(request, options);
    }
    return shared;
  }

  const promise = (async () => {
    try {
      return await resolver!(request);
    } catch (err) {
      logger.main.error(
        `[permissionPrompt] Resolver threw for ${request.extensionId}/${request.moduleId}; treating as not-now:`,
        err
      );
      return { decision: 'not-now' } as PermissionPromptResolution;
    }
  })();
  const entry: InFlightPrompt = {
    promise,
    workspacePath: request.workspacePath,
    waitingWorkspacePaths: new Set([request.workspacePath]),
  };
  inFlightByModule.set(key, entry);
  try {
    return await promise;
  } finally {
    // Clear only our own entry; a newer dialog for the same module may already hold the key.
    if (inFlightByModule.get(key) === entry) inFlightByModule.delete(key);
  }
}

let nextPromptId = 1;

export function generatePermissionPromptId(): string {
  return `perm-prompt-${Date.now()}-${nextPromptId++}`;
}
