/**
 * IPC handlers for the extension privileged-capability consent surface.
 *
 * Two channel families:
 *
 *   ext-permissions:*  - the renderer reads/writes grant rows and asks the
 *                        host to start/stop modules. Pure request/response.
 *
 *   ext-permission-prompt:*  - the bridge between the main-process
 *                              PermissionPromptResolver and the renderer
 *                              modal. Main raises a prompt event; renderer
 *                              responds; main resolves the awaiting promise.
 *
 * The IPC layer is the only thing in Phase 4 that talks to the privileged
 * host directly. The renderer should never load `PrivilegedExtensionHost`.
 */

import { app, BrowserWindow } from 'electron';
import { effectiveModulePermissions } from '@nimbalyst/extension-sdk/electronMain';
import type { ExtensionPermissionId } from '@nimbalyst/extension-sdk';
import { safeHandle, safeOn } from '../utils/ipcRegistry';
import { logger } from '../utils/logger';
import {
  grantModulePermissions,
  revokeModule,
  listEffectiveGrants,
  listGrantsAtScope,
  listEnabledModules,
  isModuleEnabled,
  clearAllGrantsForExtension,
} from '../extensions/permissionGrantStore';
import { listPermissionDescriptors } from '../extensions/permissionRegistry';
import {
  setPermissionPromptResolver,
  listWaitingWorkspacePaths,
  type PermissionPromptRequest,
  type PermissionPromptResolution,
} from '../extensions/permissionPrompt';
import {
  getPrivilegedExtensionHost,
  type ModuleHandle,
} from '../extensions/PrivilegedExtensionHost';
import { getPermissionUsageTracker } from '../extensions/permissionUsageTracker';
import { windowStates } from '../window/windowState';
import {
  selectPromptTargetWindowIds,
  windowMayHandlePrompt,
  type WindowForTargeting,
} from '../extensions/permissionPromptTargeting';
import {
  getDefaultBackendModuleLifecycleDeps,
  startBackendModule,
} from '../extensions/backendModuleLifecycle';
import { resolveExtensionBackendModules } from './ExtensionHandlers';

interface PendingPrompt {
  request: PermissionPromptRequest;
  resolve: (resolution: PermissionPromptResolution) => void;
  // Track which window the prompt was sent to so a resolution from a
  // different window's workspace is rejected and a late-mounted window
  // belonging to the right workspace can backfill.
  targetWindowIds: number[];
}

const pending = new Map<string, PendingPrompt>();

/**
 * Snapshot the live windows in the shape the pure targeting logic needs
 * (id + persisted WindowState + OS focus).
 */
function collectWindowsForTargeting(): WindowForTargeting[] {
  const focusedId = BrowserWindow.getFocusedWindow()?.id ?? null;
  const out: WindowForTargeting[] = [];
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    out.push({
      id: win.id,
      state: windowStates.get(win.id),
      focused: win.id === focusedId,
    });
  }
  return out;
}

/** Send `payload` to a specific set of window ids (skipping destroyed ones). */
function sendToWindowIds(channel: string, ids: number[], payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    if (!ids.includes(win.id)) continue;
    win.webContents.send(channel, payload);
  }
}

/**
 * Every workspace whose module start waits on this prompt: the workspace the
 * prompt was raised for, plus each workspace that joined the same shared dialog
 * afterwards. A window that hosts any of them may show and answer the prompt.
 */
function waitingPathsFor(entry: PendingPrompt): string[] {
  const { extensionId, moduleId, workspacePath } = entry.request;
  return Array.from(
    new Set([workspacePath, ...listWaitingWorkspacePaths(extensionId, moduleId)])
  );
}

/**
 * Settle one pending prompt: forget it, hand the answer to the host, and tell
 * the windows that got the modal to close it. Does nothing if the prompt is
 * already settled.
 */
function settlePending(promptId: string, resolution: PermissionPromptResolution): void {
  const entry = pending.get(promptId);
  if (!entry) return;
  pending.delete(promptId);
  entry.resolve(resolution);
  sendToWindowIds('ext-permission-prompt:resolved', entry.targetWindowIds, { promptId });
}

/**
 * A window closed. Any prompt that no longer has a live window to show it in
 * is sent again to the best remaining windows, so closing the one window that
 * held the modal does not leave the prompt stuck.
 */
function handleWindowClosed(closedWindowId: number): void {
  for (const entry of pending.values()) {
    if (!entry.targetWindowIds.includes(closedWindowId)) continue;
    const remaining = collectWindowsForTargeting().filter((w) => w.id !== closedWindowId);
    const liveIds = new Set(remaining.map((w) => w.id));
    entry.targetWindowIds = entry.targetWindowIds.filter((id) => id !== closedWindowId);
    if (entry.targetWindowIds.some((id) => liveIds.has(id))) continue;

    const nextTargets = selectPromptTargetWindowIds(remaining, waitingPathsFor(entry));
    entry.targetWindowIds = nextTargets;
    if (nextTargets.length === 0) continue;
    sendToWindowIds('ext-permission-prompt:raise', nextTargets, entry.request);
    logger.main.info(
      `[ExtensionPermissionHandlers] Window ${closedWindowId} closed; re-delivered prompt ${entry.request.id} to windows ${nextTargets.join(', ')}`
    );
  }
}

function broadcastStateChange(handle: ModuleHandle): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    win.webContents.send('ext-permissions:state-changed', handle);
  }
}

let hostListenerInstalled = false;

function ensureHostListener(): void {
  if (hostListenerInstalled) return;
  hostListenerInstalled = true;
  getPrivilegedExtensionHost().onStateChanged(broadcastStateChange);
}

export function registerExtensionPermissionHandlers(): void {
  ensureHostListener();

  // -------------------------------------------------------------------
  // Renderer-driven grant / revoke / inspection
  // -------------------------------------------------------------------

  safeHandle('ext-permissions:list-descriptors', () => {
    return listPermissionDescriptors();
  });

  safeHandle(
    'ext-permissions:list-effective',
    (_event, workspacePath?: string) => {
      return listEffectiveGrants(workspacePath);
    }
  );

  safeHandle(
    'ext-permissions:list-at-scope',
    (_event, scope: 'workspace' | 'global', workspacePath?: string) => {
      return listGrantsAtScope(scope, workspacePath);
    }
  );

  safeHandle(
    'ext-permissions:list-enabled-modules',
    (_event, workspacePath?: string) => {
      return listEnabledModules(workspacePath);
    }
  );

  safeHandle(
    'ext-permissions:is-module-enabled',
    (
      _event,
      args: {
        extensionId: string;
        moduleId: string;
        declaredPermissions: ExtensionPermissionId[];
        workspacePath?: string;
      }
    ) => {
      return isModuleEnabled(args);
    }
  );

  // Grant a module's permissions at the requested scope. Called by the
  // first-use prompt's "Enable for this workspace" / "Enable for all
  // workspaces" buttons (after the user has clicked).
  safeHandle(
    'ext-permissions:grant-module',
    (
      _event,
      args: {
        extensionId: string;
        moduleId: string;
        permissions: ExtensionPermissionId[];
        scope: 'workspace' | 'global';
        workspacePath?: string;
      }
    ) => {
      const written = grantModulePermissions(args);
      return { success: true, grants: written };
    }
  );

  // Revoke a module's grants at the given scope. Tears down the running
  // module as a side effect - revocation must be immediate.
  //
  //   workspace scope -> stop only that one module in that one workspace
  //                      (sibling modules of the same extension are unaffected)
  //   global scope    -> stop that one module across every workspace where
  //                      it is currently running; the next start will
  //                      re-evaluate the policy against the surviving rows
  safeHandle(
    'ext-permissions:revoke-module',
    async (
      _event,
      args: {
        extensionId: string;
        moduleId: string;
        scope: 'workspace' | 'global';
        workspacePath: string;
      }
    ) => {
      const removed = revokeModule(args);
      const host = getPrivilegedExtensionHost();
      if (args.scope === 'global') {
        await host.revokeAndStopModuleEverywhere(args.extensionId, args.moduleId);
      } else {
        await host.revokeAndStopModule(
          args.extensionId,
          args.moduleId,
          args.workspacePath
        );
      }
      return { success: true, removedRows: removed };
    }
  );

  // Enable a module from Settings. This is the recovery path for a module
  // stuck waiting for consent: the Settings section lists the module's
  // permissions next to the button, so the click is the user's explicit
  // consent and no extra prompt is raised.
  //
  //   workspace scope -> grant for that workspace, start the module there
  //   global scope    -> grant everywhere, start the module in every open workspace
  //
  // Prompts already open for this module that the new grant covers are settled,
  // so their modals close and the module starts that wait on them go on.
  safeHandle(
    'ext-permissions:enable-module',
    async (
      _event,
      args: {
        extensionId: string;
        moduleId: string;
        scope: 'workspace' | 'global';
        workspacePath?: string;
      }
    ) => {
      const { extensionId, moduleId, scope, workspacePath } = args;
      if (!extensionId) throw new Error('ext-permissions:enable-module: extensionId is required');
      if (!moduleId) throw new Error('ext-permissions:enable-module: moduleId is required');
      if (scope !== 'workspace' && scope !== 'global') {
        throw new Error(`ext-permissions:enable-module: unknown scope "${String(scope)}"`);
      }
      if (scope === 'workspace' && !workspacePath) {
        throw new Error('ext-permissions:enable-module: workspacePath is required for workspace scope');
      }

      // The manifest, not the renderer, says which permissions the module declares.
      const resolved = await resolveExtensionBackendModules(extensionId);
      const module = resolved?.modules.find((m) => m.id === moduleId);
      if (!module) {
        throw new Error(
          `ext-permissions:enable-module: module ${extensionId}/${moduleId} is not declared by an installed extension`
        );
      }

      grantModulePermissions({
        extensionId,
        moduleId,
        // The same filter the host uses before it asks: unknown or retired ids
        // drop out, so the grant store does not refuse the whole grant.
        permissions: effectiveModulePermissions(module.permissions),
        scope,
        workspacePath: scope === 'workspace' ? workspacePath : undefined,
      });

      // Settle prompts the grant covers. A global grant covers every waiting
      // prompt for the module; a workspace grant covers only that workspace's.
      const decision = scope === 'global' ? 'enable-global' : 'enable-workspace';
      for (const [promptId, entry] of Array.from(pending.entries())) {
        if (entry.request.extensionId !== extensionId || entry.request.moduleId !== moduleId) continue;
        if (scope === 'workspace' && entry.request.workspacePath !== workspacePath) continue;
        settlePending(promptId, { decision });
      }

      // Do not wait for the start. When this workspace's start already waits on
      // a shared prompt raised for another workspace, the start only goes on
      // after that prompt is answered, and the Settings button must not hang
      // until then. The section updates from the host state-changed event.
      void startBackendModule(
        extensionId,
        moduleId,
        // undefined = every open workspace, as the lifecycle counts them
        scope === 'workspace' ? [workspacePath!] : undefined,
        getDefaultBackendModuleLifecycleDeps()
      ).catch((error) => {
        logger.main.error(
          `[ExtensionPermissionHandlers] enable-module could not start ${extensionId}/${moduleId}:`,
          error
        );
      });
      return { success: true };
    }
  );

  // Used by the extension uninstall flow. Stops running modules and clears
  // grants. Workspace is required so the workspace-scope rows can be
  // wiped for this project; other workspaces' rows are inert (extension
  // missing on disk) and will be ignored.
  safeHandle(
    'ext-permissions:handle-uninstall',
    async (
      _event,
      args: { extensionId: string; workspacePath?: string }
    ) => {
      const host = getPrivilegedExtensionHost();
      await host.handleExtensionUninstalled(args.extensionId, args.workspacePath);
      clearAllGrantsForExtension(args);
      return { success: true };
    }
  );

  // -------------------------------------------------------------------
  // Host state / usage telemetry
  // -------------------------------------------------------------------

  safeHandle('ext-permissions:list-host-state', () => {
    return getPrivilegedExtensionHost().list();
  });

  safeHandle('ext-permissions:usage-summary', () => {
    return getPermissionUsageTracker().summarize();
  });

  safeHandle(
    'ext-permissions:usage-events-for-module',
    (_event, args: { extensionId: string; moduleId: string }) => {
      return getPermissionUsageTracker().listForModule(
        args.extensionId,
        args.moduleId
      );
    }
  );

  safeHandle('ext-permissions:usage-events-all', () => {
    return getPermissionUsageTracker().listAll();
  });

  // -------------------------------------------------------------------
  // Prompt bridge
  // -------------------------------------------------------------------

  // The host resolver: when raised, deliver the prompt to every window that
  // binds the request's workspace (primary, active rail, or warm additional
  // rail path), falling back to the focused window so a native-code consent is
  // never silently dropped. The delivered-to window ids are recorded so only a
  // window that actually received the modal may resolve it -- that, not a
  // re-derived active-path match, is what stops workspace B from approving
  // workspace A's grant.
  setPermissionPromptResolver(async (request) => {
    return new Promise<PermissionPromptResolution>((resolve) => {
      const entry: PendingPrompt = { request, resolve, targetWindowIds: [] };
      const targetWindowIds = selectPromptTargetWindowIds(
        collectWindowsForTargeting(),
        waitingPathsFor(entry)
      );
      entry.targetWindowIds = targetWindowIds;
      sendToWindowIds('ext-permission-prompt:raise', targetWindowIds, request);
      pending.set(request.id, entry);
      if (targetWindowIds.length === 0) {
        logger.main.info(
          `[ExtensionPermissionHandlers] No open window for prompt ${request.id} (workspace ${request.workspacePath}); awaiting a window to backfill via list-pending`
        );
      }
    });
  });

  safeOn('ext-permission-prompt:resolve', (event, args: {
    promptId: string;
    resolution: PermissionPromptResolution;
  }) => {
    const entry = pending.get(args.promptId);
    if (!entry) {
      // Already resolved by another window or never raised. Safe to ignore.
      return;
    }
    // Sender validation: a window may resolve a prompt only if it was actually
    // delivered the modal, or it hosts a workspace whose module start waits on
    // this prompt (the late-window backfill case, and the case where the modal
    // went to another workspace's window and nobody there answered it). This
    // prevents a window that has nothing to do with the prompt from resolving it.
    const senderWindowId = event.sender ? BrowserWindow.fromWebContents(event.sender)?.id ?? null : null;
    if (senderWindowId === null) {
      logger.main.warn(
        `[ExtensionPermissionHandlers] Dropping prompt resolve ${args.promptId}: no sender window`
      );
      return;
    }
    const authorized = windowMayHandlePrompt(
      entry.targetWindowIds,
      senderWindowId,
      windowStates.get(senderWindowId),
      waitingPathsFor(entry)
    );
    if (!authorized) {
      logger.main.warn(
        `[ExtensionPermissionHandlers] Dropping prompt resolve ${args.promptId} from window ${senderWindowId}: not a delivered-to or waiting-workspace window`
      );
      return;
    }
    // Also tells the windows that got the modal to close it.
    settlePending(args.promptId, args.resolution);
  });

  // Renderer asks: "are there any prompts still pending for me?" - used on
  // window mount so a late-opened window can render a prompt that was
  // raised before it existed. Scoped to the caller's workspace so a window
  // bound to workspace B cannot enumerate (let alone approve) workspace A's
  // pending prompts.
  safeHandle('ext-permission-prompt:list-pending', (event) => {
    const senderWindowId = event.sender ? BrowserWindow.fromWebContents(event.sender)?.id ?? null : null;
    if (senderWindowId === null) return [];
    const senderState = windowStates.get(senderWindowId);
    // A window sees a pending prompt if it was delivered the modal, or it hosts
    // a workspace whose module start waits on the prompt (so a window that opens
    // after the prompt was raised can backfill and render it). Scoped so a
    // window with no waiting workspace cannot enumerate the pending prompts.
    const visible: PermissionPromptRequest[] = [];
    for (const p of pending.values()) {
      if (!windowMayHandlePrompt(p.targetWindowIds, senderWindowId, senderState, waitingPathsFor(p))) {
        continue;
      }
      // Remember the window that got the prompt this way, so the later
      // `resolved` event closes its modal as well.
      if (!p.targetWindowIds.includes(senderWindowId)) p.targetWindowIds.push(senderWindowId);
      visible.push(p.request);
    }
    return visible;
  });

  // Show an open prompt in a window that gains focus, if that window hosts a
  // workspace waiting on it. The modal first goes only to the first
  // requester's windows; this lets another waiting workspace's window pick it
  // up as soon as the user switches to it. The renderer ignores a prompt id it
  // already shows, so a repeat send is harmless.
  app.on('browser-window-focus', (_event, win) => {
    if (win.isDestroyed()) return;
    const state = windowStates.get(win.id);
    for (const entry of pending.values()) {
      if (entry.targetWindowIds.includes(win.id)) continue;
      if (!windowMayHandlePrompt(entry.targetWindowIds, win.id, state, waitingPathsFor(entry))) continue;
      entry.targetWindowIds.push(win.id);
      sendToWindowIds('ext-permission-prompt:raise', [win.id], entry.request);
    }
  });

  // Watch each window so a prompt is not lost when the window that held its
  // modal closes.
  const watchWindowClose = (win: BrowserWindow): void => {
    const id = win.id;
    win.once('closed', () => handleWindowClosed(id));
  };
  for (const win of BrowserWindow.getAllWindows()) watchWindowClose(win);
  app.on('browser-window-created', (_event, win) => watchWindowClose(win));

  logger.main.info('[ExtensionPermissionHandlers] Handlers registered');
}
