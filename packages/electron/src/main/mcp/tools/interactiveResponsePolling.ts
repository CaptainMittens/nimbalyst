import { BrowserWindow } from "electron";
import { isClaudeCodeToolUseId } from "./interactivePromptFallback";

type InteractiveResponseMessage = {
  content: string;
  createdAt?: Date | string;
};

export function findFreshInteractiveResponse(
  messages: InteractiveResponseMessage[],
  options: {
    expectedType: string;
    idFields: readonly string[];
    acceptedIds: ReadonlySet<string>;
    /**
     * Rows older than this are ignored, except a row that names a Claude Code
     * tool_use id. That id belongs to one call only, and its card can be answered
     * before the call starts to wait (the tool still needs a permission).
     */
    notBefore: number;
    // NIM-1981: when set, accept the freshest row of expectedType regardless of
    // its ids. Used only when a single interactive prompt is pending for the
    // session, where the persisted response is unambiguously ours even though the
    // Codex tool-call ids don't line up. Ignored for a Claude Code waiter, whose
    // id is its card's own (see isClaudeCodeToolUseId).
    matchAnyId?: boolean;
  },
): Record<string, unknown> | null {
  const matchAnyId = options.matchAnyId === true
    && ![...options.acceptedIds].some(isClaudeCodeToolUseId);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const createdAt = message.createdAt instanceof Date
      ? message.createdAt.getTime()
      : typeof message.createdAt === "string"
        ? Date.parse(message.createdAt)
        : Number.NaN;
    if (!Number.isFinite(createdAt) ) continue;

    try {
      const content = JSON.parse(message.content) as Record<string, unknown>;
      if (content.type !== options.expectedType) continue;
      const namedId = options.idFields
        .map((field) => content[field])
        .find((value): value is string => typeof value === "string" && options.acceptedIds.has(value));
      const early = createdAt < options.notBefore;
      if (early && !(namedId && isClaudeCodeToolUseId(namedId))) continue;
      if (matchAnyId || namedId) return content;
    } catch {
      // Non-JSON transcript rows are unrelated to interactive responses.
    }
  }
  return null;
}

/**
 * Takes the queued copy of an answer off the prompt queue
 *
 * An answer that found no waiter is also queued for the turn end. The waiter that
 * then finds the answer calls this before it settles, so the agent gets it once.
 * A failure is only logged: a repeated answer is better than a stuck question.
 *
 * Args:
 *     sessionId::string
 *         The session that owns the question.
 *     promptId::string
 *         The id of the question card.
 *
 * Returns:
 *     Promise<void>
 *         Resolves when the copy is gone or the attempt failed.
 */
export async function dropQueuedAnswerCopy(sessionId: string, promptId: string): Promise<void> {
  if (!isClaudeCodeToolUseId(promptId)) return;
  try {
    const { completeQueuedAnswer } = await import("../../services/ai/requestUserInputOrphanedAnswer");
    const rowId = await completeQueuedAnswer(sessionId, promptId);
    if (!rowId) return;
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send("ai:promptClaimed", { sessionId, promptId: rowId });
    }
  } catch (err) {
    console.error(`[MCP Server] Failed to take the queued copy of answer ${promptId} off the queue: ${err}`);
  }
}
