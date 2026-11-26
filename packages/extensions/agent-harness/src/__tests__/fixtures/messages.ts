/**
 * Fixture rows for the dry run tests: two past sessions and the messages of the first.
 *
 * The shapes match what `host.data.query` returns for `SESSIONS_SQL` and `MESSAGES_SQL`.
 * Each Claude Code message holds `{ message: { content: [...] } }` as JSON text, the
 * same path the real `ai_agent_messages.content` column uses for an assistant frame.
 */
import type { MessageRow, SessionRow } from '../../dryRun/sql';

/**
 * Builds the JSON text of one assistant message from its content blocks.
 *
 * Args:
 *     blocks::unknown[]
 *         The content blocks, such as `text` and `tool_use` blocks.
 *
 * Returns:
 *     string
 *         The JSON text, as stored in the `content` column.
 */
const frame = (blocks: unknown[]): string => JSON.stringify({ message: { content: blocks } });

/** Two sessions: one Claude Code session, which is checked, and one Codex session, which is skipped. */
export const sessions: SessionRow[] = [
  { id: 's1', title: 'Fix login', provider: 'claude-code', created_at: '2026-11-20T10:00:00Z' },
  { id: 's2', title: 'Codex run', provider: 'codex', created_at: '2026-11-20T11:00:00Z' },
];

/**
 * Four messages of session `s1`: a force push, a text block with a Read call, a hidden
 * force push, and a row that is not JSON.
 */
export const messages: MessageRow[] = [
  {
    id: 1,
    session_id: 's1',
    created_at: '2026-11-20T10:00:01Z',
    hidden: 0,
    content: frame([
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls && git push --force origin main' } },
    ]),
  },
  {
    id: 2,
    session_id: 's1',
    created_at: '2026-11-20T10:00:02Z',
    hidden: 0,
    content: frame([
      { type: 'text', text: 'done' },
      { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/w/README.md' } },
    ]),
  },
  {
    id: 3,
    session_id: 's1',
    created_at: '2026-11-20T10:00:03Z',
    hidden: 1,
    content: frame([{ type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'git push -f' } }]),
  },
  { id: 4, session_id: 's1', created_at: '2026-11-20T10:00:04Z', hidden: 0, content: 'not json' },
];
