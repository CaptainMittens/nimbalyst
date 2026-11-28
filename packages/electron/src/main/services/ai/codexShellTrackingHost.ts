import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { SessionFilesRepository } from '@nimbalyst/runtime/storage/repositories/SessionFilesRepository';
import { OpenAICodexProvider } from '@nimbalyst/runtime/ai/server';
import { agentToolActivity } from '@nimbalyst/runtime/ai/server/agentToolActivity';
import { subscribe, unsubscribe, getSubscriberIds, drainWorkspaceEvents } from '../../file/WorkspaceEventBus';
import { contentFingerprint, isKnownFileWrite } from '../../file/knownFileWrites';
import { shouldExcludePath } from '../../utils/fileFilters';
import { workspaceFileAttributionPolicy } from '../WorkspaceFileAttributionPolicy';
import { sessionEditQuota } from '../SessionEditQuota';
import { workspaceAttributionThrottle } from '../WorkspaceAttributionThrottle';
import { notifySessionFilesUpdated } from '../sessionFilesNotify';
import { logger } from '../../utils/logger';
import { ExcludedShellCandidate, ShellFileAttribution, type ShellFileEvidence, type ShellPersistContext } from './ShellFileAttribution';
import { historyManager } from '../../HistoryManager';
import { recordClaudeShellAttributedFile } from '@nimbalyst/runtime/ai/server/claudeShellTracking';
import { shellBeforeContentLedger } from './shellBeforeContentLedger';
import { prepareShellCheckoutBaseline } from './ShellCheckoutBaseline';
import { ShellTrackingCoverage } from './ShellTrackingCoverage';
import { createShellCoverageStore } from './shellCoverageStore';
import { database } from '../../database/PGLiteDatabaseWorker';
import { codexHookScriptPath } from './harnessProtectedPaths';
import { decideWithGate, getSessionHarness, normalizeToolCall } from '@nimbalyst/runtime/ai/server/harness';
import { isHarnessStopped } from './harnessStop';
import { harnessInputHash, requestHarnessApproval, takeOneTimeAllow } from './harnessOneTimeAllow';

export const shellTrackingCoverage = new ShellTrackingCoverage({
  ...createShellCoverageStore(database),
  notify: notifySessionFilesUpdated,
});
export async function getShellTrackingCoverage(sessionIds: string[], drain = false) {
  if (
    !Array.isArray(sessionIds) ||
    sessionIds.length > 256 ||
    sessionIds.some((id) => typeof id !== 'string' || id.length > 256)
  )
    throw new Error('Invalid coverage scope');
  if (drain) {
    await shellFileAttribution.drain(sessionIds);
    if (!(await shellTrackingCoverage.flush(sessionIds))) {
      await Promise.all(
        sessionIds.map((id) => shellTrackingCoverage.reportSession(id, 'coveragePersistence'))
      );
    }
  }
  return shellTrackingCoverage.readMany(sessionIds);
}

export const shellFileAttribution = new ShellFileAttribution({
  subscribe: async (workspace, changed) => {
    const id = 'shell-hooks:' + workspace;
    let healthy = false;
    await subscribe(workspace, id, {
      onAdd: () => {},
      onChange: () => {},
      onUnlink: () => {},
      onObserved: (_event, file, at) => changed(file, at),
      onHealthChanged: (health) => {
        healthy = health.state === 'watching';
        if (health.state === 'recovering') shellFileAttribution.watcherLost(workspace);
        if (healthy) shellFileAttribution.watcherRecovered(workspace);
      },
    });
    if (!healthy || !getSubscriberIds(workspace).includes(id)) {
      unsubscribe(workspace, id);
      throw new Error('Workspace watcher unavailable');
    }
    return () => unsubscribe(workspace, id);
  },
  prepareCheckout: prepareShellCheckoutBaseline,
  activity: (generation, id, active) => shellTrackingCoverage.tool(generation, id, active),
  drainEvents: drainWorkspaceEvents,
  observation: (generation, healthy) => shellTrackingCoverage.observation(generation, healthy),
  read: async (file) => {
    if (shouldExcludePath(file)) throw new ExcludedShellCandidate('Excluded path');
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > 1_000_000) throw new ExcludedShellCandidate('Unsupported candidate');
      const content = await fs.readFile(file);
      return {
        fingerprint: contentFingerprint(content),
        modifiedAt: stat.mtimeMs,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  },
  knownWrite: (file, state) => isKnownFileWrite(file, state?.fingerprint),
  // Sessions with a running turn, plus any whose reported tools are still live
  // (a backgrounded command can outlive the watcher that marks the turn).
  otherSessions: (workspace, filePath, observedAt) => [
    ...workspaceFileAttributionPolicy.getSessionIds(workspace, filePath),
    ...agentToolActivity.activeSessions(filePath, observedAt),
  ],
  otherWriter: (sessionId, filePath, observedAt) => agentToolActivity.writerEvidence(sessionId, filePath, observedAt),
  report: (generation, reason, turnId, toolUseId, hook) => shellTrackingCoverage.record(generation, reason, turnId, toolUseId, hook),
  currentTurn: (generation) => shellTrackingCoverage.currentTurn(generation),
  persist: async (evidence, context) => {
    // Per session: one session's build output must not spend another's budget.
    // Excluded paths never reach here (`read` rejects them first).
    if (!workspaceAttributionThrottle.tryAcquire('session:' + evidence.sessionId)) return 'throttled';
    if (!(await sessionEditQuota.tryReserve(evidence.sessionId, evidence.filePath))) return 'quota';
    await SessionFilesRepository.addFileLink({
      sessionId: evidence.sessionId,
      workspaceId: evidence.workspacePath,
      filePath: evidence.filePath,
      linkType: 'edited',
      timestamp: evidence.timestamp,
      metadata: {
        toolName: 'Bash',
        operation: 'bash',
        toolUseId: evidence.toolUseId,
        source: evidence.source,
        attribution: {
          kind: 'inferred',
          method: 'shell-hook-window',
          fileTimestamp: evidence.timestamp,
        },
      },
    });
    await tagShellBaseline(evidence, context);
    recordClaudeShellAttributedFile(evidence.sessionId, evidence.filePath);
    notifySessionFilesUpdated(evidence.sessionId);
    return 'persisted';
  },
});

/**
 * Pending-review baseline for a shell-attributed file, so its diff has a
 * "before". Exact for files that were tracked and clean when the window
 * opened (the pinned revision's blob); for files already dirty, the content
 * the session's own watcher held just before the window's first change. No
 * baseline means no tag, the same as a new file. Never fails the link.
 */
async function tagShellBaseline(evidence: ShellFileEvidence, context: ShellPersistContext | undefined): Promise<void> {
  if (!context) return;
  try {
    const pending = await historyManager.getPendingTags(evidence.filePath);
    // An earlier Edit/Write or command in this session already holds the baseline.
    if (pending?.some((tag) => tag.sessionId === evidence.sessionId)) return;
    // In a Git checkout the window-start fingerprint decides; a ledger entry
    // that does not match it (committed-blob fallback, an evicted or earlier
    // change) gives no tag rather than a wrong one.
    const before = context.checkout
      ? await context.checkout.baselineContent?.(evidence.filePath, shellBeforeContentLedger.observed(evidence.sessionId, evidence.filePath))
      : shellBeforeContentLedger.beforeWindow(evidence.sessionId, evidence.filePath, context.windowStart);
    if (before === undefined) return;
    await historyManager.createTag(
      evidence.workspacePath,
      evidence.filePath,
      `ai-edit-pending-${evidence.sessionId}-${evidence.toolUseId}`,
      before,
      evidence.sessionId,
      evidence.toolUseId,
      // Inferred from a hook window, not observed at the write; an
      // authoritative writer may replace it.
      { speculative: true },
    );
  } catch (error) {
    logger.main.warn('[ShellTracking] Baseline tag failed:', error);
  }
}

/** The most bytes of one hook request the receiver reads: 2 MiB. */
const MAX_HOOK_BODY_BYTES = 2_097_152;

/** The words the agent reads when a human has to approve its call first. */
const WAITING_FOR_HUMAN_TEXT = 'Waiting for a human. Try again after approval.';

/**
 * What the receiver sends back to the hook script. `deny` stops the call. `no-decision`
 * and `allow-once` let the call go on. `allow-once` means a person approved this exact
 * call before, and the approval is now used up.
 */
type HookAnswer = { decision: 'deny' | 'no-decision' | 'allow-once'; reason?: string };

/** The answer that lets the call go on. */
const NO_DECISION_ANSWER: HookAnswer = { decision: 'no-decision' };

/** The facts of one call that the harness checks. */
type HookCallFacts = { toolName: string; toolInput: unknown; cwd: string };

/**
 * Builds a deny answer in the words the agent reads: `Harness rule <id>: <reason>`.
 *
 * @param ruleId The rule id, for example `harness:error`.
 * @param reason What went wrong, in plain words.
 * @returns A deny answer.
 */
function denyAnswer(ruleId: string, reason: string): HookAnswer {
  return { decision: 'deny', reason: `Harness rule ${ruleId}: ${reason}` };
}

/**
 * Reads the whole body of a request, up to the size limit.
 *
 * @param req The request.
 * @returns The body text, or `null` when the body is larger than 2 MiB.
 */
async function readHookBody(req: http.IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    bytes += piece.length;
    if (bytes > MAX_HOOK_BODY_BYTES) return null;
    chunks.push(piece);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Reads the hook JSON that the Codex script forwarded. It does not throw.
 *
 * @param raw The request body text.
 * @returns The parsed object, or `null` when the text is not a JSON object with a
 *   `tool_name` string of 256 characters or fewer.
 */
function parseHookBody(raw: string): Record<string, unknown> | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const p = body as Record<string, unknown>;
  if (typeof p.tool_name !== 'string' || !p.tool_name || p.tool_name.length > 256) return null;
  return p;
}

/**
 * Runs the harness checks for one call before it starts, in the fixed order: stopped,
 * empty stack, the one-time allow, then the gate. It does not throw. A session with a
 * non-empty stack gets deny `harness:error` when the one-time allow, the gate or the
 * approval request throws. A stack that cannot be read gives deny `harness:error` when
 * `harnessed` is true, and no decision when it is false.
 *
 * @param sessionId The Nimbalyst session that owns this Codex process.
 * @param facts The call that Codex wants to run.
 * @param harnessed True when the session had a harness when Codex started. A stack that
 *   cannot be read then denies the call. For a session with no harness it lets the call go.
 * @returns The answer for the hook script.
 */
async function decideHookCall(sessionId: string, facts: HookCallFacts, harnessed: boolean): Promise<HookAnswer> {
  if (isHarnessStopped(sessionId)) {
    return denyAnswer('harness:stopped', 'The user stopped this session. No tool call may run.');
  }
  let layerCount: number;
  try {
    layerCount = (await getSessionHarness(sessionId)).layers.length;
  } catch (error) {
    if (!harnessed) return NO_DECISION_ANSWER;
    const why = error instanceof Error ? error.message : String(error);
    return denyAnswer('harness:error', `The harness stack could not be read: ${why}`);
  }
  if (layerCount === 0) return NO_DECISION_ANSWER;
  try {
    return await decideForHarnessedStack(sessionId, facts);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return denyAnswer('harness:error', `The harness check failed: ${why}`);
  }
}

/**
 * The second half of `decideHookCall`, for a session whose stack has at least one layer:
 * the tool name map, the one-time allow, the gate and the approval request.
 *
 * @param sessionId The Nimbalyst session that owns this Codex process.
 * @param facts The call that Codex wants to run.
 * @returns The answer for the hook script.
 * @throws Error When the one-time allow, the gate or the approval request throws. The
 *   caller turns this into deny `harness:error`.
 */
async function decideForHarnessedStack(sessionId: string, facts: HookCallFacts): Promise<HookAnswer> {
  const call = normalizeToolCall('openai-codex', facts.toolName, facts.toolInput, facts.cwd);
  if (call === null) {
    return denyAnswer('harness:error', `The harness does not know the tool "${facts.toolName}", so it denies the call.`);
  }
  if (takeOneTimeAllow(sessionId, harnessInputHash(call))) return { decision: 'allow-once' };

  const decision = await decideWithGate(
    { sessionId, provider: 'openai-codex', toolName: facts.toolName, toolInput: facts.toolInput, cwd: facts.cwd },
    getSessionHarness,
  );
  if (decision.kind === 'deny') return denyAnswer(decision.ruleId, decision.reason);
  if (decision.kind === 'ask') {
    // The prompt opens in the background. The answer must not wait for a person.
    requestHarnessApproval(sessionId, call, decision);
    return { decision: 'deny', reason: WAITING_FOR_HUMAN_TEXT };
  }
  return NO_DECISION_ANSWER;
}

/**
 * Checks the optional identity fields of a hook body. They tell the shell tracking which
 * Codex thread made the call.
 *
 * @param p The parsed hook body.
 * @returns The identity. Every field may be undefined.
 * @throws Error When a field is present and is not a string of 256 characters or fewer.
 */
function readHookIdentity(p: Record<string, unknown>): { sessionId?: string; turnId?: string; agentType?: string } {
  for (const field of ['session_id', 'turn_id', 'agent_type'])
    if (p[field] !== undefined && (typeof p[field] !== 'string' || (p[field] as string).length > 256))
      throw new Error('Invalid hook context');
  return {
    sessionId: p.session_id as string | undefined,
    turnId: p.turn_id as string | undefined,
    agentType: p.agent_type as string | undefined,
  };
}

/**
 * Handles one hook request whose size is within the limit: checks the harness for a call
 * that has not started, and keeps the shell tracking up to date.
 *
 * @param raw The request body text.
 * @param ctx The session, the workspace, the tracking generation and the harness flag.
 * @returns The answer for the hook script.
 * @throws Error When the hook identity is invalid or the shell tracking fails. The caller
 *   turns this into HTTP 400.
 */
async function answerHookRequest(
  raw: string,
  ctx: { sessionId: string; workspace: string; generation: string; harnessed: boolean },
): Promise<HookAnswer> {
  const p = parseHookBody(raw);
  if (!p) return denyAnswer('harness:error', 'The hook request is not valid JSON with a tool name.');
  const id = p.tool_use_id;
  if (typeof id !== 'string' || id.length > 256) throw new Error('Invalid hook identity');
  const tool = p.tool_name as string;
  const identity = readHookIdentity(p);
  // Off by default; the real-Codex E2E and manual hook tracing set this.
  if (process.env.NIMBALYST_SHELL_HOOK_TRACE)
    logger.main.debug('[CodexShellTracking] Hook', JSON.stringify({
      sessionId: ctx.sessionId, event: p.hook_event_name, tool, toolUseId: id, hookSessionId: identity.sessionId,
      hookTurnId: identity.turnId, currentTurnId: shellTrackingCoverage.currentTurn(ctx.generation), agentType: identity.agentType,
    }));
  if (p.hook_event_name === 'PostToolUse') {
    await shellFileAttribution.post(ctx.generation, id, { ...identity, tool });
    return NO_DECISION_ANSWER;
  }
  // Any other event name takes the before-the-call path, so an unknown name fails closed.
  const cwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : ctx.workspace;
  const answer = await decideHookCall(ctx.sessionId, { toolName: tool, toolInput: p.tool_input, cwd }, ctx.harnessed);
  if (answer.decision !== 'deny') await shellFileAttribution.pre(ctx.generation, id, tool, identity);
  return answer;
}

/**
 * Builds the shell command that Codex runs for each hook call.
 *
 * @param script The path of the hook script.
 * @returns The command text. It scopes Electron-as-Node to the hook only, so normal agent
 *   commands keep their original environment (including commands that launch Electron apps).
 */
function buildHookCommand(script: string): string {
  return (
    (process.platform === 'win32' ? 'set "ELECTRON_RUN_AS_NODE=1" && ' : 'env ELECTRON_RUN_AS_NODE=1 ') +
    [process.execPath, script]
      .map((value) => (process.platform === 'win32' ? `"${value}"` : `'${value.replace(/'/g, `'"'"'`)}'`))
      .join(' ')
  );
}

/** What `buildRegistration` needs from `prepareShellTracking`. */
type RegistrationParts = {
  sessionId: string;
  generation: string;
  command: string;
  env: Record<string, string>;
  server: http.Server;
  /** Shared with the request handler: `true` once the registration is disposed. */
  state: { disposed: boolean };
};

/**
 * Builds the registration object that the Codex protocol uses: the hook command, the
 * environment, and the functions that report tool and turn events and clean up.
 *
 * @param parts The session, the tracking generation, the command, the environment, the
 *   loopback server and the shared `disposed` flag.
 * @returns The registration. `dispose` closes the server and releases the generation once.
 */
function buildRegistration(parts: RegistrationParts) {
  const { sessionId, generation, server, state } = parts;
  return {
    command: parts.command,
    env: parts.env,
    toolStarted: (id: string, kind: 'shell' | 'patch' | 'mcp') => shellFileAttribution.started(generation, id, kind),
    turnStarted: (id: string) => shellTrackingCoverage.turn(generation, id),
    unavailable: () => {
      void shellTrackingCoverage.unavailable(sessionId);
    },
    toolCompleted: (id: string) => {
      void shellFileAttribution.completed(generation, id);
    },
    endTurn: () => {
      const turnId = shellTrackingCoverage.currentTurn(generation);
      shellFileAttribution.endTurn(generation);
      // Keep queued event diagnostics associated with their original turn.
      void shellFileAttribution.drain([sessionId]).then(() => {
        if (turnId) shellTrackingCoverage.endTurn(generation, turnId);
        return shellTrackingCoverage.flush([sessionId]);
      });
    },
    dispose: () => {
      if (state.disposed) return;
      state.disposed = true;
      server.close();
      void shellFileAttribution
        .release(generation)
        .then(() => shellTrackingCoverage.close(generation))
        .catch((error) => logger.main.warn('[CodexShellTracking] Cleanup failed:', error));
    },
  };
}

/**
 * Starts one loopback endpoint for an owned Codex process; no port-wide cleanup.
 *
 * @param sessionId The Nimbalyst session that owns the Codex process.
 * @param workspace The workspace folder of the session.
 * @param harnessed True when the session has a harness. The returned `env` then holds
 *   `NIMBALYST_HARNESS=1`, so the hook script denies a call when the hook itself fails.
 *   The returned `env` always holds `NIMBALYST_SESSION_ID`.
 * @returns The hook registration, or `undefined` when the hook script file is missing.
 * @throws Error When the loopback port cannot open.
 */
export async function prepareShellTracking(sessionId: string, workspace: string, harnessed: boolean) {
  const script = codexHookScriptPath();
  if (!existsSync(script)) {
    await shellTrackingCoverage.unavailable(sessionId);
    return undefined;
  }
  const generation = await shellFileAttribution.register(sessionId, workspace),
    token = randomBytes(24).toString('hex');
  await shellTrackingCoverage.open(sessionId, generation);
  const state = { disposed: false };
  const server = http.createServer(async (req, res) => {
    if (state.disposed || req.method !== 'POST' || req.url !== '/' + token) {
      res.writeHead(404).end();
      return;
    }
    try {
      const raw = await readHookBody(req);
      if (raw === null) {
        res.writeHead(413).end();
        return;
      }
      const answer = await answerHookRequest(raw, { sessionId, workspace, generation, harnessed });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(answer));
    } catch {
      shellTrackingCoverage.record(generation, 'hookFailure');
      res.writeHead(400).end();
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
  } catch (error) {
    await shellFileAttribution.release(generation);
    await shellTrackingCoverage.close(generation);
    throw error;
  }
  server.unref();
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback address');
  return buildRegistration({
    sessionId,
    generation,
    command: buildHookCommand(script),
    env: {
      NIMBALYST_SHELL_HOOK_URL: `http://127.0.0.1:${address.port}/${token}`,
      NIMBALYST_SESSION_ID: sessionId,
      ...(harnessed ? { NIMBALYST_HARNESS: '1' } : {}),
    },
    server,
    state,
  });
}

/**
 * Gives the Codex provider the function that starts hook tracking for a session. The
 * provider passes `harnessed` as true when the session has a harness.
 *
 * @returns Nothing. The Codex provider keeps the function.
 */
export function configureCodexShellTracking(): void {
  OpenAICodexProvider.setShellTrackingHost(async (session, workspace, harnessed) => {
    try {
      return await prepareShellTracking(session, workspace, harnessed);
    } catch (error) {
      logger.main.warn('[CodexShellTracking] Observation unavailable:', error);
      await shellTrackingCoverage.unavailable(session);
      return undefined;
    }
  });
}
