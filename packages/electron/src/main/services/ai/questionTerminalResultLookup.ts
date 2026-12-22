/**
 * Durable counterpart to `hasTerminalizedAskUserQuestion`.
 *
 * The in-memory set is lost on restart, so an answer that arrives afterwards
 * for a question already closed (superseded by a new turn, cancelled, or
 * answered through the fallback) from an older mobile build or voice would pass
 * the repeat guard and auto-resume the session. The terminal
 * `nimbalyst_tool_result` row is the durable record, so look for it.
 */

import { getCodexToolLookupAliases } from '@nimbalyst/runtime/ai/server/toolLookupIds';
import { database } from '../../database/PGLiteDatabaseWorker';
import { hasTerminalizedAskUserQuestion } from './askUserQuestionFallbackResolution';
import { collectCalls } from '../pageCitations/citableRawRows';

export async function hasPersistedTerminalResult(sessionId: string, toolUseId: string): Promise<boolean> {
  // Both writers build the row with JSON.stringify, so the key/value pair is
  // contiguous. LIKE's `_` wildcard can over-match an id; the parse below is
  // the exact check. Whole `content` is parsed rather than sub-extracted, which
  // differs between PGLite and SQLite.
  const needle = `%"tool_use_id":${JSON.stringify(toolUseId)}%`;
  const { rows } = await database.query<{ content: string }>(
    `SELECT content FROM ai_agent_messages
     WHERE session_id = $1
       AND content LIKE '%nimbalyst_tool_result%'
       AND content LIKE $2`,
    [sessionId, needle],
  );
  return rows.some((row) => {
    try {
      const parsed = JSON.parse(row.content);
      return parsed?.type === 'nimbalyst_tool_result' && parsed.tool_use_id === toolUseId;
    } catch {
      return false;
    }
  });
}

/**
 * True when a question or structured-input prompt is already closed, under any
 * of its Codex aliases: terminalized by this process, or carrying a durable
 * terminal row. Answer entry points refuse a closed prompt before persisting or
 * emitting anything, so a stale form can never settle a newer waiter.
 */
export async function isInteractivePromptClosed(sessionId: string, promptId: string): Promise<boolean> {
  const ids = getCodexToolLookupAliases(promptId);
  if (ids.some((id) => hasTerminalizedAskUserQuestion(sessionId, id))) return true;
  for (const id of ids) {
    if (await hasPersistedTerminalResult(sessionId, id)) return true;
  }
  return false;
}

/**
 * True when a person already answered this plan. A row that only records a
 * stopped agent (`cancelled`) does not count: nobody answered that plan.
 */
export async function hasPersistedPlanAnswer(sessionId: string, requestId: string): Promise<boolean> {
  // LIKE only narrows the rows. The parse below is the exact check.
  const { rows } = await database.query<{ content: string }>(
    `SELECT content FROM ai_agent_messages
     WHERE session_id = $1
       AND content LIKE '%exit_plan_mode_response%'
       AND content LIKE $2`,
    [sessionId, `%${JSON.stringify(requestId)}%`],
  );
  return rows.some((row) => {
    try {
      const parsed = JSON.parse(row.content);
      return parsed?.type === 'exit_plan_mode_response' && parsed.requestId === requestId && !parsed.cancelled;
    } catch {
      return false;
    }
  });
}

/**
 * Tells whether a session has a saved AskUserQuestion call with this id
 *
 * A Claude Code session saves the call in its raw `claude-code` assistant row, as
 * a `tool_use` block named `mcp__nimbalyst__AskUserQuestion`. Older rows of the
 * `nimbalyst_tool_use` and `ask_user_question_request` types count too.
 *
 * Args:
 *     sessionId::string
 *         The session that owns the question.
 *     questionId::string
 *         The tool-use id of the question call.
 *
 * Returns:
 *     Promise<boolean>
 *         True when a saved row holds an AskUserQuestion call with this id.
 */
export async function hasPersistedAskUserQuestion(sessionId: string, questionId: string): Promise<boolean> {
  // LIKE only narrows the rows. The parse below is the exact check.
  const { rows } = await database.query<{ content: string }>(
    `SELECT content FROM ai_agent_messages
     WHERE session_id = $1
       AND content LIKE '%AskUserQuestion%'
       AND content LIKE $2`,
    [sessionId, `%${JSON.stringify(questionId)}%`],
  );
  return rows.some((row) => {
    try {
      const calls = new Map<string, { toolName: string; args: Record<string, unknown> }>();
      collectCalls(JSON.parse(row.content), calls);
      return calls.get(questionId)?.toolName === 'AskUserQuestion';
    } catch {
      return false;
    }
  });
}
