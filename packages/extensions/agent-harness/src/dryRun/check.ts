/**
 * The dry run: checks the tool calls of past Claude Code sessions against a harness
 * and lists the rule hits the harness would have had.
 *
 * `checkPastCalls` is a pure function. The panel runs the two queries of `sql.ts` and
 * passes the rows in, so a test passes plain rows and needs no database.
 */
import { z } from 'zod';
import { evaluateToolCall } from '../evaluate';
import type { Evaluation, ToolCall } from '../evaluate';
import type { Harness } from '../schema';
import type { MessageRow, SessionRow } from './sql';

/** What the caller can set for one dry run. */
export interface CheckOptions {
  /** The role to check as, such as `builder`. Missing means "no role", so role rules are skipped. */
  role?: string;
  /** The workspace folder. An absolute path in a past call is made relative to it before a path glob runs. */
  workspaceRoot?: string;
  /** The message limit the panel passed to `MESSAGES_SQL`. A session with exactly this many messages is reported as cut short. */
  messageLimit?: number;
}

/** One rule hit: one past tool call that one rule of the harness caught. */
export interface DryRunRow {
  /** The id of the session that made the call. */
  sessionId: string;
  /** The title of that session. */
  sessionTitle: string;
  /** The message time, as an ISO text. */
  createdAt: string;
  /** The tool name, such as `Bash`. */
  tool: string;
  /** The command, else the path, else JSON of the input, cut to 200 characters. */
  detail: string;
  /** What the harness would have done. */
  decision: 'deny' | 'ask' | 'warn' | 'log';
  /** The id of the rule that gave the decision. */
  ruleId: string;
  /** The reason text of that rule. */
  reason: string;
}

/** Everything one dry run found. */
export interface DryRunResult {
  /** How many Claude Code sessions were checked. */
  sessionsChecked: number;
  /** How many tool calls were checked. */
  callsChecked: number;
  /** The rule hits, in message order. A call the harness allows or ignores gives no row. */
  rows: DryRunRow[];
  /** How many sessions were left out for each provider that is not `claude-code`. */
  skippedByProvider: Record<string, number>;
  /** The rules that could not be judged, by rule id, with the reason and the number of calls. */
  skippedRules: Record<string, { why: string; count: number }>;
  /** How many messages did not hold valid JSON. */
  unreadableRows: number;
  /** The ids of the sessions that reached the message limit. */
  truncatedSessions: string[];
}

/** The most characters a row detail keeps. */
const DETAIL_LIMIT = 200;

/** What `parseContent` gives back when the text is not JSON. */
const UNREADABLE = Symbol('unreadable');

/**
 * Reads the `content` column of one message. A JSON column may arrive as text (SQLite)
 * or as an object (PGLite), so both are accepted.
 *
 * Args:
 *     content::unknown
 *         The column value.
 *
 * Returns:
 *     unknown
 *         The parsed value, or `UNREADABLE` when the text is not valid JSON.
 */
function parseContent(content: unknown): unknown {
  if (typeof content !== 'string') return content;
  try {
    return JSON.parse(content);
  } catch {
    return UNREADABLE;
  }
}

/**
 * The shape of one parsed message: an object whose `message.content` is a list. Each
 * list item stays unchecked here, so one bad block never drops the other blocks.
 */
const MessageSchema = z.object({ message: z.object({ content: z.array(z.unknown()) }) });

/**
 * The shape of one tool call block: `type: 'tool_use'` and a text `name`. An `input`
 * that is missing or is not an object becomes `{}`.
 */
const ToolUseSchema = z.object({
  type: z.literal('tool_use'),
  name: z.string(),
  input: z.record(z.string(), z.unknown()).catch({}),
});

/**
 * Finds the tool calls in one parsed message: each block of `message.content[]` with
 * `type: 'tool_use'`. A message whose `message.content` is not a list gives no calls.
 * A block with no text name is skipped. A block with no object `input` gets `{}`.
 *
 * Args:
 *     parsed::unknown
 *         The parsed `content` of one message.
 *
 * Returns:
 *     ToolCall[]
 *         The calls, in block order.
 */
function callsOf(parsed: unknown): ToolCall[] {
  const message = MessageSchema.safeParse(parsed);
  if (!message.success) return [];
  const calls: ToolCall[] = [];
  for (const block of message.data.message.content) {
    const use = ToolUseSchema.safeParse(block);
    if (use.success) calls.push({ tool: use.data.name, input: use.data.input });
  }
  return calls;
}

/**
 * Makes the short text that tells a reader what the call did: the command, else the
 * path, else JSON of the input, cut to 200 characters.
 *
 * Args:
 *     input::Record<string, unknown>
 *         The input of the call.
 *
 * Returns:
 *     string
 *         The detail text.
 */
function detailOf(input: Record<string, unknown>): string {
  const { command, file_path, path, notebook_path } = input;
  const text = [command, file_path, path, notebook_path].find((v): v is string => typeof v === 'string' && v !== '');
  return (text ?? JSON.stringify(input)).slice(0, DETAIL_LIMIT);
}

/**
 * Turns a database time into an ISO text. A value that is not a valid time is kept as
 * text, so one bad row never stops the run.
 *
 * Args:
 *     value::string | Date
 *         The `created_at` value, as text or a `Date`.
 *
 * Returns:
 *     string
 *         The ISO text, such as `2026-11-20T10:00:01.000Z`.
 */
function toIso(value: string | Date): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

/**
 * Adds the rules a call could not judge to the skipped-rule counts.
 *
 * Args:
 *     skippedRules::DryRunResult['skippedRules']
 *         The counts so far. This function adds to them.
 *     skipped::Evaluation['skipped']
 *         The skipped entries of one evaluation.
 */
function countSkipped(skippedRules: DryRunResult['skippedRules'], skipped: Evaluation['skipped']): void {
  for (const { ruleId, why } of skipped) {
    const known = skippedRules[ruleId];
    if (known) known.count += 1;
    else skippedRules[ruleId] = { why, count: 1 };
  }
}

/**
 * Checks the tool calls of past sessions against a harness and lists the rule hits.
 * A session of another provider is counted and left out. A hidden message is dropped.
 * A message that is not JSON adds to `unreadableRows`. Past sessions have no phase, so
 * the checker runs with the role and workspace folder from the options only.
 *
 * Args:
 *     input::{ sessions: SessionRow[]; messages: MessageRow[] }
 *         The rows of `SESSIONS_SQL` and the rows of `MESSAGES_SQL` for those sessions.
 *     harness::Harness
 *         The harness to check against.
 *     options::CheckOptions
 *         The role, the workspace folder and the message limit.
 *
 * Returns:
 *     DryRunResult
 *         The counts, the rule hits and the notes about what was not checked.
 */
export function checkPastCalls(
  input: { sessions: SessionRow[]; messages: MessageRow[] },
  harness: Harness,
  options: CheckOptions,
): DryRunResult {
  const result: DryRunResult = {
    sessionsChecked: 0,
    callsChecked: 0,
    rows: [],
    skippedByProvider: {},
    skippedRules: {},
    unreadableRows: 0,
    truncatedSessions: [],
  };
  const checked = new Map<string, SessionRow>();
  for (const session of input.sessions) {
    if (session.provider === 'claude-code') checked.set(session.id, session);
    else result.skippedByProvider[session.provider] = (result.skippedByProvider[session.provider] ?? 0) + 1;
  }
  result.sessionsChecked = checked.size;

  const messageCounts = new Map<string, number>();
  for (const message of input.messages) {
    const session = checked.get(message.session_id);
    if (!session) continue;
    messageCounts.set(session.id, (messageCounts.get(session.id) ?? 0) + 1);
    if (message.hidden) continue;
    const parsed = parseContent(message.content);
    if (parsed === UNREADABLE) {
      result.unreadableRows += 1;
      continue;
    }
    for (const call of callsOf(parsed)) {
      result.callsChecked += 1;
      const evaluation = evaluateToolCall(harness, call, { role: options.role, workspaceRoot: options.workspaceRoot });
      countSkipped(result.skippedRules, evaluation.skipped);
      const { decision } = evaluation;
      if (decision === 'deny' || decision === 'ask' || decision === 'warn' || decision === 'log') {
        result.rows.push({
          sessionId: session.id,
          sessionTitle: session.title,
          createdAt: toIso(message.created_at),
          tool: call.tool,
          detail: detailOf(call.input),
          decision,
          ruleId: evaluation.ruleId ?? '',
          reason: evaluation.reason ?? '',
        });
      }
    }
  }

  if (options.messageLimit !== undefined) {
    for (const [sessionId, count] of messageCounts) {
      if (count === options.messageLimit) result.truncatedSessions.push(sessionId);
    }
  }
  return result;
}
