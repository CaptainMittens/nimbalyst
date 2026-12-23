/**
 * #1647: a PromptForUserInput answer or cancel that reaches no live MCP waiter.
 *
 * The form outlives its waiter whenever the call ends first: the app restarted
 * (update install) and took the SDK subprocess with it, or the MCP client
 * abandoned the call, which deliberately leaves the form standing because the
 * user has decided nothing. The form still renders as pending and accepts
 * input. Before this, a submit only persisted a `request_user_input_response`
 * row that nothing reads any more, so the agent never got the answers and the
 * widget's draft was cleared.
 *
 * This is the PromptForUserInput counterpart of the AskUserQuestion fallback in
 * `registerAskUserQuestionAnswerHandler` (#773, #1116): write the terminal
 * tool_result so the form completes durably and a repeat submit is refused,
 * then resume the session with the answers in the message.
 */

import { createHash } from 'node:crypto';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { logger } from '../../utils/logger';
import {
  hasTerminalizedAskUserQuestion,
  persistInteractivePromptTerminalResult,
} from './askUserQuestionFallbackResolution';
import { isLeadTurnPending } from './drainFollowUp';
import { hasPersistedTerminalResult } from './questionTerminalResultLookup';
import { endReleasedWait, isWaitReleased, whenWaitReleaseSettles } from './waitRelease';
import { hasLiveInteractivePrompt } from '../../mcp/tools/interactivePromptLiveness';
import { getQueuedPromptsStore } from '../RepositoryManager';
import type { QueuedPrompt } from '../PGLiteQueuedPromptsStore';

export type ResumeSessionWithAnswer = (args: {
  event: Electron.IpcMainInvokeEvent;
  sessionId: string;
  workspacePath: string | undefined;
  message: string;
}) => Promise<unknown>;

let resumeSession: ResumeSessionWithAnswer | null = null;

/**
 * Names why the app asks the queue driver to look at a late answer
 *
 * `session-idle` waits for the turn to end. `send-now` starts the answer at once
 * when no window is available to run a turn.
 */
export type LateAnswerDriveReason = 'session-idle' | 'send-now';

let findLateAnswerWindow: ((workspacePath: string) => Electron.BrowserWindow | null | undefined) | null = null;

/**
 * Wires the send-message path and the queue calls that a late answer uses
 *
 * Args:
 *     value::ResumeSessionWithAnswer
 *         Starts a turn that carries the answer. AIService owns the path.
 *     publish::(sessionId: string) => Promise<void>(optional)
 *         Publishes the queue state of a session to sync.
 *     drive::`(sessionId: string, workspacePath: string, reason?: LateAnswerDriveReason) => Promise<unknown>`(optional)
 *         Asks the queue driver to look at the session. The reason defaults to the
 *         caller's own choice.
 */
export function configureRequestUserInputResume(
  value: ResumeSessionWithAnswer,
  publish?: (sessionId: string) => Promise<void>,
  drive?: (sessionId: string, workspacePath: string, reason?: LateAnswerDriveReason) => Promise<unknown>,
): void {
  resumeSession = value;
  publishQueue = publish;
  driveQueue = drive;
}

/**
 * Wires the lookup of the window that runs a late answer turn
 *
 * Args:
 *     find::`((workspacePath: string) => Electron.BrowserWindow | null | undefined) | null`
 *         Returns the window of a project. `null` removes the lookup.
 */
export function configureLateAnswerWindow(
  find: ((workspacePath: string) => Electron.BrowserWindow | null | undefined) | null,
): void {
  findLateAnswerWindow = find;
}

/**
 * True when resuming the session now would replace a turn, because sendMessage
 * aborts the running request: another prompt is blocking the turn, the turn
 * is running or streaming, or the provider has emitted a wake for a
 * turn it is about to start. A replaced Claude Code turn is left unanswered in
 * the CLI transcript, and the resumed CLI fills it with a synthetic
 * "No response requested." reply that the agent then reads as its own.
 */
export function shouldQueueAnswerUntilTurnEnds(sessionId: string): boolean {
  if (hasLiveInteractivePrompt(sessionId)) return true;
  const live = getSessionStateManager().getSessionState(sessionId);
  if (live && (live.status === 'running' || live.isStreaming)) return true;
  return isLeadTurnPending(sessionId);
}

/**
 * Same payload the live tool result carries, so the agent reads the answers
 * against the field ids of the PromptForUserInput call already in its history.
 */
/**
 * NIM-7649: an answer to an older card while another prompt blocks the turn.
 * Resuming now would replace that turn (sendMessage aborts the running
 * request), so the answer goes through the prompt queue and is sent when the
 * turn ends. The id is derived from the card, so a repeat cannot queue it twice.
 */
export async function queueAnswerUntilTurnEnds(args: {
  sessionId: string;
  promptId: string;
  message: string;
  publish?: (sessionId: string) => Promise<void>;
  /**
   * Asks the queue driver to look at the row. The turn's own end dispatches
   * the queue, but it may have ended before the row existed; a drive while the
   * turn still runs just waits for it to go idle.
   */
  drive?: () => Promise<unknown>;
}): Promise<void> {
  const { sessionId, promptId, message, publish, drive } = args;
  const id = queuedAnswerId(sessionId, promptId);
  const queue = getQueuedPromptsStore();
  if (!(await queue.get(id))) {
    // Not a human turn: it must not supersede other open questions.
    await queue.create({ id, sessionId, prompt: message, documentContext: { promptOrigin: 'interactive-question' } });
  }
  await publish?.(sessionId);
  await drive?.();
}

let publishQueue: ((sessionId: string) => Promise<void>) | undefined;
let driveQueue: ((sessionId: string, workspacePath: string, reason?: LateAnswerDriveReason) => Promise<unknown>) | undefined;

/** Queue rows created by queueAnswerUntilTurnEnds, and only those. */
const ANSWER_ID_PREFIX = 'answer-';

/** The queue row id of the answer to one card. The same card always gives the same id. */
function queuedAnswerId(sessionId: string, promptId: string): string {
  return `${ANSWER_ID_PREFIX}${createHash('sha256').update(JSON.stringify([sessionId, promptId])).digest('hex')}`;
}

/**
 * Completes the queued answer to one card, for a waiting call that took the answer itself
 *
 * Args:
 *     sessionId::string
 *         The session that owns the card.
 *     promptId::string
 *         The id of the question card.
 *
 * Returns:
 *     Promise<string | null>
 *         The id of the completed queue row. `null` when no answer waits in the queue.
 */
export async function completeQueuedAnswer(sessionId: string, promptId: string): Promise<string | null> {
  const queue = getQueuedPromptsStore();
  const id = queuedAnswerId(sessionId, promptId);
  if (!(await queue.get(id)) || !(await queue.claim(id))) return null;
  await queue.complete(id);
  await publishQueue?.(sessionId).catch((err) => console.error(`[SessionHandlers] Failed to publish the queue after an early answer: ${err}`));
  return id;
}

const RESUME_HEADER = /^\[Resuming after [^\]\n]*\]\n+/;
export const LATE_ANSWER_PREAMBLE =
  "[The user answered one of your earlier questions while you were working. The call that asked it had already ended, so the answer arrives as this message rather than as that call's result.]";

/**
 * Claims the answers queued for a running Claude Code turn so the runtime's
 * late-answer hook can hand them to the turn at its next tool boundary. The
 * claim keeps the turn-end dispatch from sending them a second time, and an
 * answer the dispatch already took is skipped. `settle(true)` completes them;
 * `settle(false)` puts them back in the queue for the turn end.
 */
export async function takeLateAnswersForRunningTurn(
  sessionId: string,
  notifyClaimed?: (promptId: string) => void,
): Promise<{ text: string; settle(delivered: boolean): Promise<void> } | null> {
  const queue = getQueuedPromptsStore();
  const claimed: QueuedPrompt[] = [];
  for (const row of await queue.listPending(sessionId)) {
    if (!row.id.startsWith(ANSWER_ID_PREFIX)) continue;
    const taken = await queue.claim(row.id);
    if (taken) claimed.push(taken);
  }
  if (claimed.length === 0) return null;

  return {
    text: [LATE_ANSWER_PREAMBLE, ...claimed.map((row) => row.prompt.replace(RESUME_HEADER, ''))].join('\n\n'),
    settle: async (delivered) => {
      for (const row of claimed) {
        try {
          if (delivered) {
            await queue.complete(row.id);
            notifyClaimed?.(row.id);
          } else if (queue.releaseClaim) {
            // Flip the claim back to pending in place: the row is never absent,
            // so a failed write leaves it claimed (the boot sweep recovers it)
            // instead of deleting what the user typed.
            await queue.releaseClaim(row.id);
          } else {
            // Same id, so a repeat answer still cannot queue it twice.
            await queue.delete(row.id);
            await queue.create({ id: row.id, sessionId, prompt: row.prompt, documentContext: row.documentContext });
          }
        } catch (err) {
          console.error(`[SessionHandlers] Failed to settle queued answer ${row.id} (delivered=${delivered}): ${err}`);
        }
      }
      console.log(`[SessionHandlers] ${claimed.length} queued answer(s) ${delivered ? 'handed to the running turn' : 'returned to the queue'}: ${sessionId}`);
      await publishQueue?.(sessionId).catch((err) => console.error(`[SessionHandlers] Failed to publish the queue after a late answer: ${err}`));
    },
  };
}

/**
 * Tells whether a question card already has a terminal result
 *
 * Args:
 *     sessionId::string
 *         The session that owns the card.
 *     promptId::string
 *         The id of the question card.
 *
 * Returns:
 *     Promise<boolean>
 *         True when this process terminalized the card or a saved row holds the
 *         result.
 */
export async function hasTerminalResult(sessionId: string, promptId: string): Promise<boolean> {
  return hasTerminalizedAskUserQuestion(sessionId, promptId) || (await hasPersistedTerminalResult(sessionId, promptId));
}

/**
 * Starts the one turn that carries a late answer, or queues it behind a running turn
 *
 * Args:
 *     args::`{ sessionId: string; workspacePath: string | undefined; promptId: string; message: string; event?: Electron.IpcMainInvokeEvent }`
 *         The session, its project, the card id, the answer message and the
 *         event of the click. Without an event the step looks up a project window.
 *
 * Returns:
 *     Promise<void>
 *         Resolves when the turn is started in the background or the answer is queued.
 */
export async function startLateAnswerTurn(args: {
  sessionId: string;
  workspacePath: string | undefined;
  promptId: string;
  message: string;
  event?: Electron.IpcMainInvokeEvent;
}): Promise<void> {
  const { sessionId, workspacePath, promptId, message, event } = args;
  const drive = driveQueue;
  const queueAnswer = (reason: LateAnswerDriveReason) =>
    queueAnswerUntilTurnEnds({
      sessionId,
      promptId,
      message,
      publish: publishQueue,
      drive: drive && workspacePath ? () => drive(sessionId, workspacePath, reason) : undefined,
    });

  // The old turn of a released session can still unwind. Wait for its end, so its
  // post-loop finishes before the new turn clears the mark. The wait stops after 10 s.
  if (isWaitReleased(sessionId)) await whenWaitReleaseSettles(sessionId);

  // A turn is running or blocked on another prompt (the answer was for an
  // older card). Resuming would abort that turn, since sendMessage replaces
  // the running request; the answer is queued for when it ends (NIM-7649).
  // A released session keeps `waiting_for_input`, which holds a `session-idle`
  // drive forever. Its old turn has no process, so its answer goes as `send-now`.
  if (shouldQueueAnswerUntilTurnEnds(sessionId)) {
    console.warn(`[SessionHandlers] Prompt ${promptId} has no live waiter but the turn is still running; queuing the answer: ${sessionId}`);
    await queueAnswer(isWaitReleased(sessionId) ? 'send-now' : 'session-idle').catch((err) => console.error(`[SessionHandlers] Failed to queue the answer for ${promptId}: ${err}`));
    return;
  }

  const window = workspacePath ? findLateAnswerWindow?.(workspacePath) : undefined;
  const turnEvent = event ?? (window && !window.isDestroyed()
    ? ({ sender: window.webContents, senderFrame: window.webContents.mainFrame } as Electron.IpcMainInvokeEvent)
    : undefined);
  if (!turnEvent) {
    console.warn(`[SessionHandlers] No window to start the turn for the answer to ${promptId}; queuing it: ${sessionId}`);
    await queueAnswer('send-now').catch((err) => console.error(`[SessionHandlers] Failed to queue the answer for ${promptId}: ${err}`));
    return;
  }
  if (!resumeSession) {
    console.error(`[SessionHandlers] Resume is not configured; answer for ${promptId} was not delivered`);
    return;
  }

  console.log(`[SessionHandlers] No live waiter for prompt ${promptId}, auto-resuming session: ${sessionId}`);
  const resume = resumeSession;
  setImmediate(() => {
    resume({ event: turnEvent, sessionId, workspacePath, message }).catch((err) => {
      console.error(`[SessionHandlers] Failed to auto-resume session after a late answer: ${err}`);
    });
  });
}

/**
 * Saves the terminal result of a late question answer and starts the turn that carries it
 *
 * Args:
 *     args::`{ sessionId: string; questionId: string; answers: Record<string, string>; session: { provider: string; workspacePath?: string }; event?: Electron.IpcMainInvokeEvent }`
 *         The session, the card id, the answers, the session facts and the click event.
 *
 * Returns:
 *     Promise<'resumed' | 'already-answered' | 'saved'>
 *         `already-answered` when the card has a terminal result. `saved` when the
 *         provider is `claude-code-cli`, which has no turn to start. Else `resumed`.
 */
export async function resumeWithLateAskUserQuestionAnswer(args: {
  sessionId: string;
  questionId: string;
  answers: Record<string, string>;
  session: { provider: string; workspacePath?: string };
  event?: Electron.IpcMainInvokeEvent;
}): Promise<'resumed' | 'already-answered' | 'saved'> {
  const { sessionId, questionId, answers, session, event } = args;
  // Issue #773: without a terminal tool_result the widget stayed pending, so
  // every re-click auto-resumed again. Refuse a repeat answer for a question
  // this process already terminalized.
  // The in-memory set is empty after a restart; the durable row is not,
  // so a late answer from an older mobile build or voice is refused too.
  if (await hasTerminalResult(sessionId, questionId)) {
    logger.main.info(
      `[AIService] AskUserQuestion already answered without a live handler; ignoring repeat: ${questionId}`
    );
    return 'already-answered';
  }

  // Issue #1116: terminalize the tool call BEFORE resuming. The live paths
  // (provider resolve / MCP settle / abort) each write this row; the fallback
  // did not, so the widget never completed and came back on every remount.
  await persistInteractivePromptTerminalResult({
    sessionId,
    questionId,
    answers,
    cancelled: false,
  });

  // The auto-resume is an in-process recovery: it re-enters the provider
  // with the answer so the SDK resumes from its stored providerSessionId.
  // `claude-code-cli` has nothing of the sort to resume -- sendMessageHandler
  // submits into a live CLI composer, so this would type "[Resuming after
  // answering a question]" into whatever that terminal is doing now, as if
  // the user had written it. The answer is already durable: the response row
  // above settles the waiting MCP handler through its DB poll (see
  // interactiveToolHandlers), and the tool_result just persisted completes
  // the widget.
  if (session.provider === 'claude-code-cli') {
    logger.main.info(
      `[AIService] No live handler for AskUserQuestion on ${session.provider}; leaving the answer for the MCP handler rather than auto-resuming: ${sessionId}`
    );
    return 'saved';
  }

  const answerText = Object.entries(answers)
    .map(([question, answer]) => `${question}: ${answer}`)
    .join('\n');
  const resumeMessage = `[Resuming after answering a question]\n\n${answerText}`;

  await startLateAnswerTurn({
    sessionId,
    workspacePath: session.workspacePath,
    promptId: questionId,
    message: resumeMessage,
    event,
  });
  return 'resumed';
}

export function buildRequestUserInputResumeMessage(answers: Record<string, unknown>): string {
  return `[Resuming after the user submitted a PromptForUserInput form]\n\n${JSON.stringify({ answers }, null, 2)}`;
}

/**
 * Saves the result of a form that no live waiter holds, then resumes or ends the wait
 *
 * A cancelled form ends the wait of a released session with one idle step.
 * A form that is not cancelled starts one new turn for a `claude-code` session.
 *
 * Args:
 *     `args::{ event?: Electron.IpcMainInvokeEvent; sessionId: string; promptId: string; answers: Record<string, unknown>; cancelled: boolean; respondedBy: 'desktop' | 'mobile'; session: { provider: string; workspacePath?: string } | null }`
 *         The form, its answers, who answered and the session record.
 *
 * Returns:
 *     Promise<boolean>
 *         False when another answer already closed the form. This answer then does nothing.
 */
export async function settleOrphanedRequestUserInput(args: {
  event?: Electron.IpcMainInvokeEvent;
  sessionId: string;
  promptId: string;
  answers: Record<string, unknown>;
  cancelled: boolean;
  respondedBy: 'desktop' | 'mobile';
  session: { provider: string; workspacePath?: string } | null;
}): Promise<boolean> {
  const { event, sessionId, promptId, answers, cancelled, respondedBy, session } = args;

  // The desktop and the phone can both see an open form and arrive here together.
  // The persist call below marks the form before its first await, so with no await
  // between this check and that mark, only the first answer passes.
  if (hasTerminalizedAskUserQuestion(sessionId, promptId)) {
    logger.main.info(`[SessionHandlers] PromptForUserInput form already answered; ignoring the second answer: ${promptId}`);
    return false;
  }
  // Terminalize before resuming so the resumed turn cannot see an open form.
  await persistInteractivePromptTerminalResult({ sessionId, questionId: promptId, answers, cancelled, respondedBy });

  if (cancelled) {
    // A cancelled form on a released session ends its wait with one idle step.
    await endReleasedWait(sessionId);
    return true;
  }
  if (!session) {
    console.warn(`[SessionHandlers] Session not found for orphaned PromptForUserInput answer: ${sessionId}`);
    return true;
  }
  // As in the AskUserQuestion fallback: the CLI path's send-message handler
  // types into the live CLI composer as if the user wrote it, and nothing there
  // resumes from a stored provider session.
  if (session.provider === 'claude-code-cli') {
    console.warn(`[SessionHandlers] No live waiter for PromptForUserInput on claude-code-cli; not auto-resuming: ${sessionId}`);
    return true;
  }
  await startLateAnswerTurn({
    sessionId,
    workspacePath: session.workspacePath,
    promptId,
    message: buildRequestUserInputResumeMessage(answers),
    event,
  });
  return true;
}
