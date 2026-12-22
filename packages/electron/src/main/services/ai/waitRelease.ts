import type { WaitReleaseFacts } from '@nimbalyst/runtime/ai/server/providers/ClaudeCodeProvider';
import { countLiveInteractivePrompts } from '../../mcp/tools/interactivePromptLiveness';

const MS_PER_MINUTE = 60_000;

/**
 * Holds the time that a caller waits for a released turn to unwind, in ms
 */
export const WAIT_RELEASE_SETTLE_TIMEOUT_MS = 10_000;

/**
 * Names the reason that a release does not happen now
 *
 * Attributes:
 *     reason::string
 *         A short plain description of the first rule that matched.
 *     retry::boolean
 *         True when the check runs again after a full wait. False when the
 *         release stops until a new question starts a new wait.
 */
export interface WaitReleaseBlocker {
  reason: string;
  retry: boolean;
}

/**
 * Holds the facts that one release check reads
 *
 * Attributes:
 *     minutes::number
 *         The setting in minutes. 0 means Never.
 *     facts::WaitReleaseFacts | null
 *         The provider facts of the live turn. `null` means no process lives.
 *     waitToolUseIds::string[]
 *         The tool-use ids of all question waits of the session.
 *     livePromptCount::number
 *         The interactive prompts that block the session now.
 *     youngestWaitMs::number
 *         The time in ms that the newest question wait has run.
 */
export interface WaitReleaseCheckInput {
  minutes: number;
  facts: WaitReleaseFacts | null;
  waitToolUseIds: string[];
  livePromptCount: number;
  youngestWaitMs: number;
}

/**
 * Holds the app hooks that the release uses
 *
 * Attributes:
 *     minutes::() => number
 *         Reads the setting in minutes. 0 means Never.
 *     facts::(sessionId: string) => WaitReleaseFacts | null
 *         Reads the provider facts of a session. `null` means no process lives.
 *     closeProcess::(sessionId: string) => void
 *         Closes the `claude` process of the session. May throw.
 *     setNotStreaming::(sessionId: string) => void
 *         Marks the session as not streaming.
 *     setIdle::(sessionId: string) => Promise<void>
 *         Sets the session idle when the released wait ends.
 *     log::(line: string) => void
 *         Writes one log line.
 */
export interface WaitReleaseDeps {
  minutes: () => number;
  facts: (sessionId: string) => WaitReleaseFacts | null;
  closeProcess: (sessionId: string) => void;
  setNotStreaming: (sessionId: string) => void;
  setIdle: (sessionId: string) => Promise<void>;
  log: (line: string) => void;
}

/**
 * Holds one question wait of one session
 */
interface PendingWait {
  toolUseId: string;
  startedAt: number;
  settleAsReleased: () => void;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Holds the open end of an unwind wait of one released session
 */
interface UnwindWait {
  promise: Promise<void>;
  end: () => void;
}

let currentDeps: WaitReleaseDeps | null = null;
const pendingWaits = new Map<string, PendingWait[]>();
const releasedSessions = new Set<string>();
const unwindWaits = new Map<string, UnwindWait>();

/**
 * Finds the first rule that stops a release
 *
 * Args:
 *     input::WaitReleaseCheckInput
 *         The setting, the provider facts and the state of the question waits.
 *
 * Returns:
 *     WaitReleaseBlocker | null
 *         The first rule that matched, in the order of the release rules. `null`
 *         means the release may go ahead.
 */
export function waitReleaseBlocker(input: WaitReleaseCheckInput): WaitReleaseBlocker | null {
  const { minutes, facts, waitToolUseIds, livePromptCount, youngestWaitMs } = input;
  if (minutes === 0) return { reason: 'the setting is Never', retry: false };
  if (!facts) return { reason: 'no process lives', retry: false };
  if (waitToolUseIds.length === 0) return { reason: 'no question waits', retry: false };
  if (livePromptCount !== waitToolUseIds.length) {
    return { reason: 'another prompt is open', retry: true };
  }
  if (facts.pendingUserInteraction) {
    return { reason: 'the provider waits on another prompt', retry: true };
  }
  if (facts.teammateWork) return { reason: 'a teammate lives in the process', retry: true };
  if (facts.runningTaskToolUseIds.some((id) => id === undefined || !waitToolUseIds.includes(id))) {
    return { reason: 'background work lives in the process', retry: true };
  }
  if (facts.toolCallsInFlight !== waitToolUseIds.length) {
    return { reason: 'another tool call runs', retry: true };
  }
  if (youngestWaitMs < minutes * MS_PER_MINUTE) {
    return { reason: 'a newer question has not waited the full time', retry: true };
  }
  return null;
}

/**
 * Connects the module to the app hooks, or disconnects it
 *
 * Args:
 *     deps::WaitReleaseDeps | null
 *         The app hooks. `null` stops new timers, and a timer that ends does nothing.
 */
export function configureWaitRelease(deps: WaitReleaseDeps | null): void {
  currentDeps = deps;
}

/**
 * Stops the timer of one wait
 *
 * Args:
 *     wait::PendingWait
 *         The wait whose timer stops.
 */
function stopTimer(wait: PendingWait): void {
  if (wait.timer !== null) {
    clearTimeout(wait.timer);
    wait.timer = null;
  }
}

/**
 * Starts the release timer of one wait for the full time of the setting
 *
 * Args:
 *     sessionId::string
 *         The session of the wait.
 *     wait::PendingWait
 *         The wait that gets the timer.
 */
function startTimer(sessionId: string, wait: PendingWait): void {
  const deps = currentDeps;
  if (!deps) return;
  let minutes: number;
  try {
    minutes = deps.minutes();
  } catch (error) {
    deps.log(`[WaitRelease] Could not read the setting for session ${sessionId}: ${String(error)}`);
    return;
  }
  if (!(minutes > 0)) return;
  stopTimer(wait);
  wait.timer = setTimeout(() => onTimerEnd(sessionId, wait), minutes * MS_PER_MINUTE);
}

/**
 * Starts the wait for the unwind of a released session
 *
 * Args:
 *     sessionId::string
 *         The released session. A wait that is still open for it ends first.
 */
function startUnwindWait(sessionId: string): void {
  unwindWaits.get(sessionId)?.end();
  let end: () => void = () => {};
  const promise = new Promise<void>((resolve) => { end = resolve; });
  unwindWaits.set(sessionId, { promise, end });
}

/**
 * Ends the unwind wait of a session, when one is open
 *
 * Args:
 *     sessionId::string
 *         The session whose unwind wait ends.
 */
function endUnwindWait(sessionId: string): void {
  const unwind = unwindWaits.get(sessionId);
  if (!unwind) return;
  unwindWaits.delete(sessionId);
  unwind.end();
}

/**
 * Runs the release check when a wait timer ends, then releases or tries again
 *
 * Args:
 *     sessionId::string
 *         The session of the wait.
 *     wait::PendingWait
 *         The wait whose timer ended.
 */
function onTimerEnd(sessionId: string, wait: PendingWait): void {
  wait.timer = null;
  const deps = currentDeps;
  const waits = pendingWaits.get(sessionId);
  if (!deps || !waits || !waits.includes(wait)) return;
  const now = Date.now();
  let blocker: WaitReleaseBlocker | null;
  try {
    blocker = waitReleaseBlocker({
      minutes: deps.minutes(),
      facts: deps.facts(sessionId),
      waitToolUseIds: waits.map((entry) => entry.toolUseId),
      livePromptCount: countLiveInteractivePrompts(sessionId),
      youngestWaitMs: now - Math.max(...waits.map((entry) => entry.startedAt)),
    });
  } catch (error) {
    deps.log(`[WaitRelease] Could not check session ${sessionId}: ${String(error)}`);
    startTimer(sessionId, wait);
    return;
  }
  if (blocker) {
    if (blocker.retry) startTimer(sessionId, wait);
    return;
  }
  releaseSession(sessionId, wait, waits, now);
}

/**
 * Closes the process of a session, sets the mark and settles each wait
 *
 * Args:
 *     sessionId::string
 *         The session to release.
 *     firing::PendingWait
 *         The wait whose timer ended. It gets a new timer when the close fails.
 *     waits::PendingWait[]
 *         All waits of the session.
 *     now::number
 *         The time of the check in ms.
 */
function releaseSession(
  sessionId: string,
  firing: PendingWait,
  waits: PendingWait[],
  now: number,
): void {
  const deps = currentDeps;
  if (!deps) return;
  try {
    deps.closeProcess(sessionId);
  } catch (error) {
    deps.log(`[WaitRelease] Could not release session ${sessionId}: ${String(error)}`);
    startTimer(sessionId, firing);
    return;
  }
  releasedSessions.add(sessionId);
  startUnwindWait(sessionId);
  try {
    deps.setNotStreaming(sessionId);
  } catch (error) {
    deps.log(`[WaitRelease] Could not clear the streaming flag of ${sessionId}: ${String(error)}`);
  }
  pendingWaits.delete(sessionId);
  waits.forEach(stopTimer);
  const minutes = Math.round((now - Math.min(...waits.map((entry) => entry.startedAt))) / MS_PER_MINUTE);
  for (const wait of waits) {
    try {
      wait.settleAsReleased();
    } catch (error) {
      deps.log(`[WaitRelease] Could not settle question ${wait.toolUseId}: ${String(error)}`);
    }
  }
  deps.log(`[WaitRelease] Released session ${sessionId} after ${minutes} minutes`);
}

/**
 * Registers a question wait and starts its release timer
 *
 * Args:
 *     sessionId::string
 *         The session that waits.
 *     toolUseId::string
 *         The tool-use id of the question call.
 *     settleAsReleased::() => void
 *         Settles the question when the release happens.
 *
 * Returns:
 *     () => void
 *         Stops the timer and removes the wait. Safe to call more than one time.
 */
export function registerReleasableWait(
  sessionId: string,
  toolUseId: string,
  settleAsReleased: () => void,
): () => void {
  const wait: PendingWait = { toolUseId, startedAt: Date.now(), settleAsReleased, timer: null };
  const waits = pendingWaits.get(sessionId) ?? [];
  waits.push(wait);
  pendingWaits.set(sessionId, waits);
  startTimer(sessionId, wait);
  return () => {
    stopTimer(wait);
    const current = pendingWaits.get(sessionId);
    if (!current) return;
    const index = current.indexOf(wait);
    if (index >= 0) current.splice(index, 1);
    if (current.length === 0) pendingWaits.delete(sessionId);
  };
}

/**
 * Tells whether the app released the process of a session
 *
 * Args:
 *     sessionId::string
 *         The session to check.
 *
 * Returns:
 *     boolean
 *         True from the release until a turn start or the end of the wait.
 */
export function isWaitReleased(sessionId: string): boolean {
  return releasedSessions.has(sessionId);
}

/**
 * Clears the released mark of a session and ends its unwind wait
 *
 * Args:
 *     sessionId::string
 *         The session whose mark clears.
 */
export function clearWaitReleased(sessionId: string): void {
  releasedSessions.delete(sessionId);
  endUnwindWait(sessionId);
}

/**
 * Ends the unwind wait of a session, after its released turn finished
 *
 * Args:
 *     sessionId::string
 *         The released session. The mark stays.
 */
export function noteReleasedTurnUnwound(sessionId: string): void {
  endUnwindWait(sessionId);
}

/**
 * Waits until a released turn unwinds, up to the settle timeout
 *
 * Args:
 *     sessionId::string
 *         The session to wait for.
 *
 * Returns:
 *     Promise<void>
 *         Resolves at once when the session has no unwind wait. Else resolves when
 *         that wait ends or after `WAIT_RELEASE_SETTLE_TIMEOUT_MS`.
 */
export function whenWaitReleaseSettles(sessionId: string): Promise<void> {
  const unwind = unwindWaits.get(sessionId);
  if (!unwind) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timeout = setTimeout(resolve, WAIT_RELEASE_SETTLE_TIMEOUT_MS);
    void unwind.promise.then(() => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

/**
 * Ends a released wait: clears the mark and sets the session idle
 *
 * Args:
 *     sessionId::string
 *         The session whose released wait ends.
 *
 * Returns:
 *     Promise<boolean>
 *         False when the session has no mark. True after the idle step finished.
 */
export async function endReleasedWait(sessionId: string): Promise<boolean> {
  if (!releasedSessions.has(sessionId)) return false;
  clearWaitReleased(sessionId);
  await currentDeps?.setIdle(sessionId);
  return true;
}

/**
 * Stops every timer and clears all waits, marks and hooks
 */
export function resetWaitRelease(): void {
  for (const waits of pendingWaits.values()) waits.forEach(stopTimer);
  pendingWaits.clear();
  releasedSessions.clear();
  for (const unwind of unwindWaits.values()) unwind.end();
  unwindWaits.clear();
  currentDeps = null;
}
