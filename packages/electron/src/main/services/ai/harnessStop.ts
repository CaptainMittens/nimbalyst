/**
 * Stop and resume of a harnessed session.
 *
 * A stopped session starts no new turn: `MessageStreamingHandler.handle` refuses it,
 * and `AIService.tryDispatchNextQueuedPrompt` sends no queued prompt to it. The stop
 * state lives in two places. The in-memory flag is what the gates read, and it is set
 * first so no turn can start while the stop is still being written. The durable copy is
 * `metadata.stoppedBy` on the session row, so a stop survives an app restart.
 *
 * The stop key is host-controlled: `updateMetadata` on the session store drops it. So
 * this module writes and clears the key with its own SQL, the way the extension owner
 * bag is written (`OWNER_METADATA_MERGE_SQL`).
 */
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { AgentMessagesRepository } from '@nimbalyst/runtime/storage/repositories/AgentMessagesRepository';
import { assertHarnessSupported } from '@nimbalyst/runtime/ai/server/harness';
import { getSessionHarness } from '@nimbalyst/runtime/ai/adapters/sessionStore';
import { database } from '../../database/PGLiteDatabaseWorker';
import { logger } from '../../utils/logger';
import { STOPPED_BY_KEY } from '../extensionSessions/sessionOwnership';
import { getQueuedPromptsStore } from '../RepositoryManager';

/**
 * The statement that sets `metadata.stoppedBy`. Params: [json patch, session id].
 * `metadata || $1` is translated for SQLite (json_patch) and is the same merge the
 * owner bag uses. `RETURNING id` shows whether the session row exists. Both backends
 * run it: PGLite natively, SQLite through the dialect translator.
 */
export const STOPPED_BY_SET_SQL =
  `UPDATE ai_sessions SET metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb WHERE id = $2 RETURNING id`;

/**
 * The statement that removes `metadata.stoppedBy`. Params: [session id].
 * `metadata - 'key'` is translated for SQLite (json_remove).
 */
export const STOPPED_BY_CLEAR_SQL =
  `UPDATE ai_sessions SET metadata = COALESCE(metadata, '{}'::jsonb) - '${STOPPED_BY_KEY}' WHERE id = $1 RETURNING id`;

/** What the stop state of a session holds. */
export interface HarnessStopState {
  /** The reason given to the stop. */
  reason: string;
  /** The time of the stop, in milliseconds since 1970. */
  at: number;
}

/** What `getHarnessStatus` returns to the renderer. */
export interface HarnessStatus {
  /** How many layers the session's harness stack holds. */
  layerCount: number;
  /** The provider id of the session. */
  provider: string;
  /** The stop state, or null when the session runs. */
  stopped: HarnessStopState | null;
}

type Interrupter = (sessionId: string) => Promise<unknown>;

const stoppedSessions = new Map<string, HarnessStopState>();
/**
 * Session ids whose stored `stoppedBy` is already in the flag map. A session is read from
 * the store once. After that, stop and resume keep the flag current, so a turn on a
 * session without a harness costs no extra read.
 */
const hydratedSessions = new Set<string>();
let interrupter: Interrupter | null = null;

/**
 * Registers the function that interrupts the running turn of a session.
 * `registerTurnControlHandlers` calls this once with the AIService method.
 *
 * Args:
 *     fn::(sessionId: string) => Promise<unknown>
 *         Interrupts the turn that runs on the session, if any.
 */
export function setHarnessInterrupter(fn: Interrupter): void {
  interrupter = fn;
}

/**
 * Reads the in-memory stop flag. The harness gate of Task 23 uses it as `isStopped`.
 *
 * Args:
 *     sessionId::string
 *         The id of the session.
 *
 * Returns:
 *     boolean
 *         True while the session is stopped.
 */
export function isHarnessStopped(sessionId: string): boolean {
  return stoppedSessions.has(sessionId);
}

/**
 * Sets the in-memory stop flag. The flag alone starts no durable write.
 *
 * Args:
 *     sessionId::string
 *         The id of the session.
 *     reason::string
 *         The reason for the stop.
 *     at::number
 *         The time of the stop, in milliseconds since 1970. The default is now.
 */
export function markHarnessStopped(sessionId: string, reason = '', at: number = Date.now()): void {
  stoppedSessions.set(sessionId, { reason, at });
}

/**
 * Clears the in-memory stop flag and forgets that the session was read from the store,
 * so the next `hydrateStoppedFlag` reads the stored copy again. The durable copy stays
 * as it is.
 *
 * Args:
 *     sessionId::string
 *         The id of the session.
 */
export function clearHarnessStoppedFlag(sessionId: string): void {
  stoppedSessions.delete(sessionId);
  hydratedSessions.delete(sessionId);
}

/** Reads a JSON column value that arrives as an object (PGLite) or as text (SQLite). */
function asRecord(value: unknown): Record<string, unknown> | null {
  const parsed = typeof value === 'string' ? safeJsonParse(value) : value;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Reads `metadata.stoppedBy` from a session row. Returns null when the key is missing or broken. */
function readStoppedBy(metadata: unknown): HarnessStopState | null {
  const stoppedBy = asRecord(asRecord(metadata)?.[STOPPED_BY_KEY]);
  if (!stoppedBy) return null;
  return {
    reason: typeof stoppedBy.reason === 'string' ? stoppedBy.reason : '',
    at: typeof stoppedBy.at === 'number' ? stoppedBy.at : 0,
  };
}

/**
 * Sets the in-memory flag from a stored row and remembers that the session was read.
 * A row without the key leaves the flag as it is.
 */
function applyStoredStop(sessionId: string, metadata: unknown): void {
  const stored = readStoppedBy(metadata);
  if (stored && !stoppedSessions.has(sessionId)) {
    markHarnessStopped(sessionId, stored.reason, stored.at);
  }
  hydratedSessions.add(sessionId);
}

function requireInterrupter(): Interrupter {
  if (!interrupter) {
    throw new Error('Harness stop is not wired: no interrupter is registered');
  }
  return interrupter;
}

/**
 * Stops a session. In this order: the in-memory flag, `metadata.stoppedBy`, a transcript
 * row with the reason, the failure of every pending queued prompt, and the interrupt of
 * the running turn. If a later step fails, the flag stays set, so the session stays stopped.
 *
 * Args:
 *     sessionId::string
 *         The id of the session.
 *     reason::string
 *         The reason. It goes to the session row, the transcript and the failed prompts.
 *
 * Throws:
 *     Error
 *         When no interrupter is registered, or when the session does not exist
 *         (the flag is cleared again in that case), or when a database write fails.
 */
export async function stopSessionByHarness(sessionId: string, reason: string): Promise<void> {
  const interrupt = requireInterrupter();
  const at = Date.now();
  markHarnessStopped(sessionId, reason, at);
  hydratedSessions.add(sessionId);
  const patch = JSON.stringify({ [STOPPED_BY_KEY]: { by: 'harness', reason, at } });
  const { rows } = await database.query<{ id: string }>(STOPPED_BY_SET_SQL, [patch, sessionId]);
  if (rows.length === 0) {
    clearHarnessStoppedFlag(sessionId);
    throw new Error(`Session not found: ${sessionId}`);
  }
  // The transcript row is a courtesy. A failed write must not keep the queue failure
  // and the interrupt from running, because a running turn would keep using tools.
  try {
    await AgentMessagesRepository.create({
      sessionId,
      source: 'claude-code',
      direction: 'output',
      content: JSON.stringify({
        type: 'system',
        subtype: 'informational',
        level: 'warning',
        content: `Harness stopped this session: ${reason}`,
      }),
      hidden: false,
      createdAt: new Date(at),
    });
  } catch (rowError) {
    logger.main.error(`[harnessStop] Could not write the stop row for session ${sessionId}:`, rowError);
  }
  await getQueuedPromptsStore().failAllPendingForSession(sessionId, reason);
  await interrupt(sessionId);
}

/**
 * Resumes a stopped session. It removes `metadata.stoppedBy` first and then clears the
 * in-memory flag, so a failed write leaves the session stopped.
 *
 * Args:
 *     sessionId::string
 *         The id of the session.
 *
 * Throws:
 *     Error
 *         When the session does not exist or the database write fails.
 */
export async function resumeSessionByHarness(sessionId: string): Promise<void> {
  const { rows } = await database.query<{ id: string }>(STOPPED_BY_CLEAR_SQL, [sessionId]);
  if (rows.length === 0) {
    throw new Error(`Session not found: ${sessionId}`);
  }
  clearHarnessStoppedFlag(sessionId);
  hydratedSessions.add(sessionId);
}

/**
 * Sets the in-memory flag from `metadata.stoppedBy`. After an app restart the flag is
 * empty, so every gate calls this before it reads the flag. It reads the store once per
 * session id; later calls return at once, because stop and resume keep the flag current.
 * It never clears the flag. A session that does not exist is not remembered.
 *
 * Args:
 *     sessionId::string
 *         The id of the session.
 */
export async function hydrateStoppedFlag(sessionId: string): Promise<void> {
  if (hydratedSessions.has(sessionId)) return;
  const session = await AISessionsRepository.get(sessionId);
  if (session) applyStoredStop(sessionId, session.metadata);
}

/**
 * The turn gate that `MessageStreamingHandler.handle` runs before a turn starts.
 *
 * Args:
 *     sessionId::string
 *         The id of the session.
 *     provider::string
 *         The provider id of the session now, because a session can change provider.
 *     loadedMetadata::Record<string, unknown> | undefined
 *         The metadata the caller already loaded with the session. When given, the flag
 *         is set from it and the store is not read. The stack read still runs every turn.
 *
 * Returns:
 *     Promise<'stopped' | 'ok'>
 *         'stopped' when the session is stopped, so the turn must not start.
 *
 * Throws:
 *     HarnessUnsupportedError
 *         When the session has a harness and the provider has no harness adapter.
 */
export async function checkHarnessTurnGate(
  sessionId: string,
  provider: string,
  loadedMetadata?: Record<string, unknown>,
): Promise<'stopped' | 'ok'> {
  if (loadedMetadata !== undefined && !hydratedSessions.has(sessionId)) {
    applyStoredStop(sessionId, loadedMetadata);
  } else {
    await hydrateStoppedFlag(sessionId);
  }
  if (isHarnessStopped(sessionId)) return 'stopped';
  assertHarnessSupported(provider, await getSessionHarness(sessionId));
  return 'ok';
}

/**
 * Interrupts the turn of a session that is stopped. `handle` calls this on the first
 * streamed message, which catches a stop that came after the turn gate.
 *
 * Args:
 *     sessionId::string
 *         The id of the session.
 *
 * Returns:
 *     Promise<boolean>
 *         True when the session was stopped and the interrupt ran.
 */
export async function interruptIfHarnessStopped(sessionId: string): Promise<boolean> {
  if (!isHarnessStopped(sessionId)) return false;
  await requireInterrupter()(sessionId);
  return true;
}

/**
 * Reads the harness state of a session for the renderer.
 *
 * Args:
 *     sessionId::string
 *         The id of the session.
 *
 * Returns:
 *     Promise<HarnessStatus>
 *         The layer count, the provider id and the stop state (null when running).
 *
 * Throws:
 *     Error
 *         When the session does not exist.
 */
export async function getHarnessStatus(sessionId: string): Promise<HarnessStatus> {
  const stack = await getSessionHarness(sessionId);
  const session = await AISessionsRepository.get(sessionId);
  applyStoredStop(sessionId, session?.metadata);
  const stopped = stoppedSessions.get(sessionId);
  return {
    layerCount: stack.layers.length,
    provider: session?.provider ?? '',
    stopped: stopped ? { reason: stopped.reason, at: stopped.at } : null,
  };
}
