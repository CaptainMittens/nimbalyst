// @vitest-environment node
/**
 * Tests for the dry run: `checkPastCalls`, `summaryLine` and the two SQL texts.
 *
 * The input is the fixture of two past sessions and four messages, or a small set of
 * rows built in the test. No database and no screen is involved.
 */
import { describe, expect, it } from 'vitest';
import { checkPastCalls, mergeResults } from '../dryRun/check';
import type { MessageRow } from '../dryRun/sql';
import { summaryLine } from '../dryRun/summary';
import type { DryRunResult, DryRunRow } from '../dryRun/check';
import { parseHarness } from '../schema';
import type { Harness } from '../schema';
import { TEMPLATES } from '../templates';
import { messages, sessions } from './fixtures/messages';

/**
 * Reads one starter template into a typed harness.
 *
 * Args:
 *     name::string
 *         The template name, such as `lead-and-children`.
 *
 * Returns:
 *     Harness
 *         The typed harness.
 */
const load = (name: string): Harness => parseHarness(TEMPLATES.find((t) => t.name === name)!.text).harness!;

/** The solo-build template, the harness of the spec fixture (the first template). */
const SOLO = parseHarness(TEMPLATES[0].text).harness!;

/** The lead-and-children template, which has role and phase rules. */
const LEAD = load('lead-and-children');

/**
 * A small harness with three `log` rules, one for `Bash` commands that start with
 * `echo`, one for `Read` calls and one for any `mcp__` tool.
 */
const LOGGER = parseHarness(`
harness: logger
version: 1
rules:
  - id: log-echo
    when: before-tool
    if:
      tool: Bash
      command: "^echo"
    then: ask
    reason: Echo seen.
    strength: log
  - id: log-read
    when: before-tool
    if:
      tool: Read
    then: ask
    reason: Read seen.
    strength: log
  - id: log-mcp
    when: before-tool
    if:
      tool: "mcp__*"
    then: ask
    reason: MCP seen.
    strength: log
`).harness!;

/** A small harness with one `allow` wall, for `Bash` commands that start with `ls`. */
const ALLOWER = parseHarness(`
harness: allower
version: 1
rules:
  - id: allow-ls
    when: before-tool
    if:
      tool: Bash
      command: "^ls"
    then: allow
    reason: Listing is fine.
    strength: wall
`).harness!;

/**
 * Builds one message row of session `s1` from content blocks.
 *
 * Args:
 *     id::number
 *         The message id.
 *     blocks::unknown[]
 *         The content blocks of the assistant message.
 *     extra::Partial<MessageRow>
 *         Fields that replace the defaults, such as `hidden`.
 *
 * Returns:
 *     MessageRow
 *         The row.
 */
const msg = (id: number, blocks: unknown[], extra: Partial<MessageRow> = {}): MessageRow => ({
  id,
  session_id: 's1',
  created_at: '2026-11-20T10:00:00Z',
  hidden: 0,
  content: JSON.stringify({ message: { content: blocks } }),
  ...extra,
});

/**
 * Builds one `tool_use` block.
 *
 * Args:
 *     name::string
 *         The tool name.
 *     input::unknown
 *         The tool input.
 *
 * Returns:
 *     Record<string, unknown>
 *         The block.
 */
const use = (name: string, input?: unknown): Record<string, unknown> => ({ type: 'tool_use', id: 'x', name, input });

/** The first Claude Code session of the fixture, as a one-item session list. */
const S1 = [sessions[0]];

/**
 * Builds a result for the summary tests.
 *
 * Args:
 *     sessionsChecked::number
 *         How many sessions were checked.
 *     decisions::DryRunRow['decision'][]
 *         One decision per row.
 *
 * Returns:
 *     DryRunResult
 *         A result with those rows and nothing else.
 */
const resultOf = (sessionsChecked: number, decisions: DryRunRow['decision'][]): DryRunResult => ({
  sessionsChecked,
  callsChecked: 0,
  rows: decisions.map((decision) => ({
    sessionId: 's1',
    sessionTitle: 't',
    createdAt: '2026-11-20T10:00:00.000Z',
    tool: 'Bash',
    detail: 'x',
    decision,
    ruleId: 'r',
    reason: 'why',
  })),
  skippedByProvider: {},
  skippedRules: {},
  unreadableRows: 0,
  truncatedSessions: [],
});

/** Checks the dry run that tests past tool calls against a harness. */
describe('checkPastCalls', () => {
  /** The fixture gives the counts that the spec lists (criterion 7). */
  it('the fixture gives the spec counts', () => {
    const result = checkPastCalls({ sessions, messages }, SOLO, {});
    expect(result.sessionsChecked).toBe(1);
    expect(result.callsChecked).toBe(2);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].ruleId).toBe('no-force-push');
    expect(result.rows[0].detail).toBe('ls && git push --force origin main');
    expect(result.rows[0].decision).toBe('deny');
    expect(result.skippedByProvider).toEqual({ codex: 1 });
    expect(result.unreadableRows).toBe(1);
    expect(result.truncatedSessions).toEqual([]);
  });

  /** A hidden message makes no row and adds no call. */
  it('a hidden row is not checked', () => {
    const hidden = messages.filter((m) => m.id === 3);
    expect(hidden[0].hidden).toBe(1);
    const result = checkPastCalls({ sessions, messages: hidden }, SOLO, {});
    expect(result.callsChecked).toBe(0);
    expect(result.rows).toEqual([]);
    expect(result.unreadableRows).toBe(0);
  });

  /** A session whose message count equals the limit is listed as cut short. */
  it('a session at the message limit is reported', () => {
    const result = checkPastCalls({ sessions, messages }, SOLO, { messageLimit: 4 });
    expect(result.truncatedSessions).toEqual(['s1']);
  });

  /** A message of a session that is not a Claude Code session is not checked. */
  it('a message of a skipped session is ignored', () => {
    const stray = msg(9, [use('Bash', { command: 'git push --force' })], { session_id: 's2' });
    const result = checkPastCalls({ sessions, messages: [stray] }, SOLO, {});
    expect(result.callsChecked).toBe(0);
    expect(result.rows).toEqual([]);
  });

  /** A rule that needs a phase is counted as skipped, because past sessions have no phase. */
  it('skipped rules are counted', () => {
    const edit = msg(1, [use('Edit', { file_path: '/w/a.ts' })]);
    const result = checkPastCalls({ sessions: S1, messages: [edit] }, LEAD, {});
    expect(result.skippedRules['plan-before-edit']).toEqual({ why: 'phase not known', count: 1 });
  });

  /** The `role` option reaches the checker, so a role rule can match. */
  it('a role option reaches the checker', () => {
    const commit = msg(1, [use('Bash', { command: 'git commit -m x' })]);
    const result = checkPastCalls({ sessions: S1, messages: [commit] }, LEAD, { role: 'builder' });
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].ruleId).toBe('only-opus-git');
  });

  /** The detail is the command, else the path, else JSON of the input, cut to 200 characters. */
  it('detail is the command, else the path, else JSON, cut to 200 characters', () => {
    const long = `echo ${'a'.repeat(295)}`;
    expect(long).toHaveLength(300);
    const result = checkPastCalls(
      {
        sessions: S1,
        messages: [
          msg(1, [use('Bash', { command: long })]),
          msg(2, [use('Read', { file_path: '/w/README.md' })]),
          msg(3, [use('mcp__x__y', { q: 1 })]),
        ],
      },
      LOGGER,
      {},
    );
    expect(result.rows.map((r) => r.ruleId)).toEqual(['log-echo', 'log-read', 'log-mcp']);
    expect(result.rows[0].detail).toHaveLength(200);
    expect(result.rows[0].detail).toBe(long.slice(0, 200));
    expect(result.rows[1].detail).toBe('/w/README.md');
    expect(result.rows[2].detail).toBe('{"q":1}');
  });

  /** A row keeps the session title, the tool, the reason and the message time. */
  it('a row carries the session and rule facts', () => {
    const result = checkPastCalls({ sessions, messages }, SOLO, {});
    expect(result.rows[0]).toMatchObject({
      sessionId: 's1',
      sessionTitle: 'Fix login',
      createdAt: '2026-11-20T10:00:01.000Z',
      tool: 'Bash',
      reason: 'Never force-push. Ask the user.',
    });
  });

  /** PGLite returns booleans, null, Date objects and string ids; none of them breaks the run. */
  it('PGLite value shapes are accepted', () => {
    const block = [use('Read', { file_path: '/w/README.md' })];
    const result = checkPastCalls(
      {
        sessions: S1,
        messages: [
          msg(1, block, { hidden: false, created_at: new Date('2026-11-20T10:00:01Z') as unknown as string }),
          msg(2, block, { hidden: null }),
          msg(3, block, { hidden: true }),
          msg(4, block, { content: { message: { content: block } } as unknown as string }),
          msg(5, block, { id: '5' }),
        ],
      },
      LOGGER,
      {},
    );
    expect(result.callsChecked).toBe(4);
    expect(result.rows).toHaveLength(4);
    expect(result.rows[0].createdAt).toBe('2026-11-20T10:00:01.000Z');
    expect(result.unreadableRows).toBe(0);
  });

  /** Review Focus 1: rows the dry run cannot use are skipped quietly, with no throw. */
  it('rows the dry run cannot use are skipped quietly', () => {
    const stringContent = msg(1, [], { content: JSON.stringify({ message: { content: 'hello' } }) });
    const noInput = msg(2, [use('Bash')]);
    const badCommand = msg(3, [use('Bash', { command: 42 })]);
    const result = checkPastCalls({ sessions: S1, messages: [stringContent, noInput, badCommand] }, SOLO, {});
    expect(result.unreadableRows).toBe(0);
    expect(result.rows).toEqual([]);
    expect(result.callsChecked).toBe(2);
  });

  /** A block with an input that is not an object still gives a call, with input `{}`. A block that is not `tool_use` is skipped. */
  it('a bad input becomes an empty object and a non-tool_use block is skipped', () => {
    const text = { type: 'text', text: 'hello' };
    const result = checkPastCalls(
      { sessions: S1, messages: [msg(1, [text, use('Read', 'not an object'), use('Read', ['a']), use('Read', null)])] },
      LOGGER,
      {},
    );
    expect(result.callsChecked).toBe(3);
    expect(result.rows.map((r) => r.detail)).toEqual(['{}', '{}', '{}']);
  });

  /** A block with no text name is skipped and does not drop the blocks beside it. */
  it('a block with no text name is skipped and its neighbours stay', () => {
    const noName = { type: 'tool_use', id: 'x', name: 7, input: {} };
    const result = checkPastCalls(
      { sessions: S1, messages: [msg(1, [noName, use('Read', { file_path: '/w/a.ts' })])] },
      LOGGER,
      {},
    );
    expect(result.callsChecked).toBe(1);
    expect(result.rows.map((r) => r.ruleId)).toEqual(['log-read']);
  });

  /** Two `tool_use` blocks in one message give two checked calls, in block order. */
  it('two tool_use blocks in one message give two calls', () => {
    const result = checkPastCalls(
      {
        sessions: S1,
        messages: [msg(1, [use('Bash', { command: 'echo hi' }), use('Read', { file_path: '/w/README.md' })])],
      },
      LOGGER,
      {},
    );
    expect(result.callsChecked).toBe(2);
    expect(result.rows.map((r) => r.ruleId)).toEqual(['log-echo', 'log-read']);
  });

  /** A call that only an `allow` rule matches is checked but gives no row (spec D6, step 6). */
  it('a call that matches only an allow rule gives no row', () => {
    const result = checkPastCalls(
      { sessions: S1, messages: [msg(1, [use('Bash', { command: 'ls -la' })])] },
      ALLOWER,
      {},
    );
    expect(result.callsChecked).toBe(1);
    expect(result.rows).toEqual([]);
  });

  /** A session with fewer messages than the limit is not listed as cut short. */
  it('a session under the message limit is not reported', () => {
    const result = checkPastCalls({ sessions, messages }, SOLO, { messageLimit: 5 });
    expect(result.truncatedSessions).toEqual([]);
  });
});

/** Checks how the dry run counts the rules that it skipped. */
describe('skipped rule counts', () => {
  /**
   * A rule id is user text. `constructor` is a valid id, and it must count like any
   * other id and must never write to the global `Object`.
   */
  it('a rule named constructor is counted as skipped and does not touch Object', () => {
    const harness = parseHarness(`
harness: odd-id
version: 1
phases: [plan, build]
rules:
  - id: constructor
    when: before-tool
    if:
      tool: Edit
      phase: build
    then: deny
    reason: Odd id.
    strength: wall
`).harness!;
    const edit = (id: number) => msg(id, [use('Edit', { file_path: '/w/a.ts' })]);
    const result = checkPastCalls({ sessions: S1, messages: [edit(1), edit(2)] }, harness, {});
    expect(Object.entries(result.skippedRules)).toEqual([['constructor', { why: 'phase not known', count: 2 }]]);
    expect((Object as unknown as { count?: unknown }).count).toBeUndefined();
  });
});

/** Checks that the results of single sessions merge into one result. */
describe('mergeResults', () => {
  /** Checking each session alone and merging gives the same result as one check of all sessions. */
  it('per-session results merge into the all-at-once result', () => {
    const second = { ...sessions[0], id: 's3', title: 'Second' };
    const rows = [
      ...messages,
      ...messages.map((m) => ({ ...m, id: Number(m.id) + 10, session_id: 's3' })),
    ];
    const all = [sessions[0], sessions[1], second];
    const options = { messageLimit: 4 };
    const whole = checkPastCalls({ sessions: all, messages: rows }, SOLO, options);
    const merged = mergeResults(
      all.map((session) =>
        checkPastCalls({ sessions: [session], messages: rows.filter((m) => m.session_id === session.id) }, SOLO, options),
      ),
    );
    expect(merged).toEqual(whole);
    expect(whole.sessionsChecked).toBe(2);
    expect(whole.rows).toHaveLength(2);
    expect(whole.truncatedSessions).toEqual(['s1', 's3']);
  });

  /** The skipped-rule counts of two parts add up, and an id like `constructor` stays a normal key. */
  it('skipped rule counts add up across parts, including the id constructor', () => {
    const part = (count: number): DryRunResult => ({
      ...resultOf(1, []),
      skippedRules: Object.assign(Object.create(null), { constructor: { why: 'phase not known', count } }),
    });
    const merged = mergeResults([part(1), part(2)]);
    expect(Object.entries(merged.skippedRules)).toEqual([['constructor', { why: 'phase not known', count: 3 }]]);
    expect((Object as unknown as { count?: unknown }).count).toBeUndefined();
  });
});

/** Checks the one-line summary text of a dry run result. */
describe('summaryLine', () => {
  /** A result with no checked session says so. */
  it('summaryLine of an empty result is No sessions found', () => {
    expect(summaryLine(resultOf(0, []))).toBe('No sessions found');
  });

  /** The fixture result counts one hit and one wall deny, in singular form. */
  it('summaryLine counts hits and wall denies', () => {
    const result = checkPastCalls({ sessions, messages }, SOLO, {});
    expect(summaryLine(result)).toBe('Checked 1 session — 1 rule hit, 1 at wall deny');
  });

  /** Two sessions and three hits use the plural forms; D is 0 on purpose. */
  it('summaryLine uses plural forms for 2 sessions and 3 hits', () => {
    expect(summaryLine(resultOf(2, ['warn', 'log', 'ask']))).toBe('Checked 2 sessions — 3 rule hits, 0 at wall deny');
  });
});
