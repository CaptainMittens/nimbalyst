/**
 * Tests for the harness file list and the dry run panel.
 *
 * The file list tests check the shell commands that go to `exec` and the names that
 * come back. The panel tests check the queries the panel sends, the summary line and
 * the rows it shows. A fake host stands in for the Nimbalyst host, so no database and
 * no shell run.
 */
import type { ComponentType } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as rtl from '@testing-library/react';
import type { ExecResult, PanelHost } from '@nimbalyst/extension-sdk';
import { checkPastCalls } from '../dryRun/check';
import { MESSAGES_SQL, SESSIONS_SQL } from '../dryRun/sql';
import { summaryLine } from '../dryRun/summary';
import { parseHarness } from '../schema';
import { findHarnessFiles, harnessFilePath, listHarnessFiles, readHarnessFile } from '../panel/harnessFiles';
import type { HarnessFileRef } from '../panel/harnessFiles';
import { DryRunPanel } from '../panel/DryRunPanel';

/**
 * The real `checkPastCalls`, wrapped in a spy, so a test can read which rows each
 * check received. The answer of the function does not change.
 */
vi.mock('../dryRun/check', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../dryRun/check')>();
  return { ...actual, checkPastCalls: vi.fn(actual.checkPastCalls) };
});

const { render, screen, fireEvent, cleanup, waitFor, act } = rtl;

afterEach(cleanup);

/** A harness with one wall rule that denies a force push. */
const HARNESS_TEXT = `harness: force-push-check
version: 1
rules:
  - id: no-force-push
    when: before-tool
    then: deny
    strength: wall
    reason: No force push.
    if:
      tool: Bash
      command: 'git push.*--force'
`;

/** The shell command that lists the `.harness` files in the workspace root folder. */
const WORKSPACE_FIND = "find . -maxdepth 1 -type f -name '*.harness'";

/** The text shown when the picker finds no file. */
const EMPTY_PICKER =
  'No harness files found. Add one to .nimbalyst/harnesses/. On Windows the picker does not work in this version.';

/** A harness with a role and a wall rule that applies to that role only. */
const ROLE_HARNESS_TEXT = `harness: role-check
version: 1
roles:
  builder: {}
rules:
  - id: builder-no-force-push
    when: before-tool
    then: deny
    strength: wall
    reason: Builders never force push.
    if:
      tool: Bash
      command: 'git push.*--force'
      role: [builder]
`;

/**
 * Builds the answer of a command that ended well or badly.
 *
 * Args:
 *     stdout::string
 *         The text the command printed.
 *     exitCode::number
 *         The exit code. 0 means success.
 *
 * Returns:
 *     ExecResult
 *         The result in the shape `host.exec` returns.
 */
function execResult(stdout: string, exitCode = 0): ExecResult {
  return { success: exitCode === 0, stdout, stderr: '', exitCode };
}

/** What a test can change in the fake host. */
interface FakeHostOptions {
  /** The `ls` output of the project folder. Default: `team.harness`. */
  projectLs?: string;
  /** The `ls` output of the user folder. Default: nothing. */
  userLs?: string;
  /** The `find` output of the workspace root folder, such as `./team.harness`. Default: the `find` command fails with exit 127. */
  workspaceLs?: string;
  /** The exit code of the `find` command for the workspace root. Default: 0 when `workspaceLs` is set. */
  workspaceExit?: number;
  /** The exit code of both `ls` commands. Default: 0. */
  lsExit?: number;
  /** The text `cat` prints. Default: the force-push harness. */
  fileText?: string;
  /** The answer of `cat`, from the command. Wins over `fileText`. */
  cat?: (cmd: string) => ExecResult;
  /** The folder `getGlobalBasePath` returns. Default: `/g`. */
  globalBase?: string;
  /** The answer of `data.query`, from the SQL text and the parameters. Default: no rows. It may return a promise. */
  query?: (sql: string, params?: unknown[]) => unknown[] | Promise<unknown[]>;
  /** The transcript component. Missing means the host has no `components`. */
  transcript?: ComponentType<{ sessionId: string }>;
}

/**
 * Makes a fake host with a scripted `exec` and `data.query`.
 *
 * Args:
 *     options::FakeHostOptions
 *         What to change from the defaults.
 *
 * Returns:
 *     { host: PanelHost; exec: ReturnType<typeof vi.fn>; query: ReturnType<typeof vi.fn> }
 *         The host and the two spies, so a test can read the calls.
 */
function fakeHost(options: FakeHostOptions = {}) {
  const exec = vi.fn(async (cmd: string): Promise<ExecResult> => {
    if (cmd.startsWith('ls -1 -- ')) return execResult(options.userLs ?? '', options.lsExit);
    if (cmd.startsWith('ls -1 ')) return execResult(options.projectLs ?? 'team.harness\n', options.lsExit);
    if (cmd.startsWith('cat -- ')) return options.cat ? options.cat(cmd) : execResult(options.fileText ?? HARNESS_TEXT);
    if (cmd === WORKSPACE_FIND && options.workspaceLs !== undefined) return execResult(options.workspaceLs, options.workspaceExit);
    return execResult('', 127);
  });
  const query = vi.fn(async (sql: string, params?: unknown[]) => (options.query ? options.query(sql, params) : []));
  const host = {
    workspacePath: '/ws',
    exec,
    files: { getGlobalBasePath: async () => options.globalBase ?? '/g' },
    data: { query },
    components: options.transcript ? { SessionTranscript: options.transcript } : undefined,
  } as unknown as PanelHost;
  return { host, exec, query };
}

/**
 * Makes the JSON text of one Claude Code message that holds one Bash call.
 *
 * Args:
 *     command::string
 *         The shell command of the call.
 *
 * Returns:
 *     string
 *         The `content` column text.
 */
function bashMessage(command: string): string {
  return JSON.stringify({ message: { content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } });
}

/**
 * Answers the two dry run queries with one Claude Code session and one force push.
 *
 * Args:
 *     sql::string
 *         The SQL text of the query.
 *
 * Returns:
 *     unknown[]
 *         The rows for that query.
 */
function oneSessionRows(sql: string): unknown[] {
  if (sql === SESSIONS_SQL) {
    return [{ id: 's1', title: 'Fix login', provider: 'claude-code', created_at: '2026-11-20T10:00:00Z' }];
  }
  return [
    { id: 1, session_id: 's1', created_at: '2026-11-20T10:00:01Z', hidden: 0, content: bashMessage('git push --force') },
  ];
}

/**
 * Shows the panel, waits until the file picker has its entries, and clicks Run.
 *
 * Args:
 *     host::PanelHost
 *         The fake host.
 *
 * Returns:
 *     HTMLElement
 *         The root of the rendered panel.
 */
async function renderAndRun(host: PanelHost): Promise<HTMLElement> {
  const { container } = render(<DryRunPanel host={host} />);
  await screen.findByLabelText('Harness file');
  fireEvent.click(screen.getByRole('button', { name: 'Run' }));
  return container;
}

/**
 * Reads the summary line of the panel.
 *
 * Args:
 *     container::HTMLElement
 *         The root of the rendered panel.
 *
 * Returns:
 *     string | undefined
 *         The text of the summary line, or undefined while there is none.
 */
function summaryText(container: HTMLElement): string | undefined {
  return container.querySelector('.dry-run-summary')?.textContent ?? undefined;
}

/**
 * Reads the notes of the panel as one text.
 *
 * Args:
 *     container::HTMLElement
 *         The root of the rendered panel.
 *
 * Returns:
 *     string
 *         The text of every note, one per line.
 */
function notesText(container: HTMLElement): string {
  return Array.from(container.querySelectorAll('.dry-run-note'), (el) => el.textContent).join('\n');
}

/** Checks that the list of harness files keeps only safe names. */
describe('listHarnessFiles', () => {
  /** A name with a `;` or a wrong ending never reaches a later shell command. */
  it('listHarnessFiles keeps only valid names', async () => {
    const { host } = fakeHost({ projectLs: 'a.harness\nb;rm.harness\nnotes.md\n', userLs: '' });
    expect(await listHarnessFiles(host)).toEqual([{ folder: 'project', dir: '.nimbalyst/harnesses', name: 'a.harness' }]);
  });

  /** A folder that does not exist gives an empty list, not an error. */
  it('a failed ls gives an empty list', async () => {
    const { host } = fakeHost({ lsExit: 1 });
    expect(await listHarnessFiles(host)).toEqual([]);
  });

  /** A quote in the base path would break out of the single quotes, so the folder is refused. */
  it('a base path with a single quote skips the user folder', async () => {
    const { host, exec } = fakeHost({ globalBase: "/g'x", userLs: 'u.harness\n' });
    const files = await listHarnessFiles(host);
    expect(exec.mock.calls.some(([cmd]) => String(cmd).includes("/g'x"))).toBe(false);
    expect(files.some((file) => file.folder === 'user')).toBe(false);
  });

  /** A skipped user folder comes back with a reason, so the panel can say why the list is short. */
  it('findHarnessFiles gives a skip reason when the base path has a single quote', async () => {
    const { host } = fakeHost({ globalBase: "/Users/O'Brien", projectLs: 'a.harness\n' });
    const found = await findHarnessFiles(host);
    expect(found.files).toEqual([{ folder: 'project', dir: '.nimbalyst/harnesses', name: 'a.harness' }]);
    expect(found.skipped).toContain('single quote');
    const normal = await findHarnessFiles(fakeHost().host);
    expect(normal.skipped).toBeNull();
  });

  /** The two commands have the exact form of the spec. */
  it('ls commands have the spec form', async () => {
    const { host, exec } = fakeHost();
    await listHarnessFiles(host);
    const commands = exec.mock.calls.map(([cmd]) => cmd);
    expect(commands).toContain('ls -1 .nimbalyst/harnesses');
    expect(commands).toContain("ls -1 -- '/g/harnesses'");
  });

  /** The same name in both folders is two entries, the project one first. */
  it('a project harness and a user harness with the same name are two entries', async () => {
    const { host } = fakeHost({ projectLs: 'team.harness\n', userLs: 'team.harness\n' });
    expect(await listHarnessFiles(host)).toEqual([
      { folder: 'project', dir: '.nimbalyst/harnesses', name: 'team.harness' },
      { folder: 'user', dir: '/g/harnesses', name: 'team.harness' },
    ]);
  });

  /** The workspace root files sit after the project files and before the user files. */
  it('root files are listed after the project files and before the user files', async () => {
    const { host, exec } = fakeHost({ projectLs: 'p.harness\n', workspaceLs: './w.harness\n./x.harness\n', userLs: 'u.harness\n' });
    expect(await listHarnessFiles(host)).toEqual([
      { folder: 'project', dir: '.nimbalyst/harnesses', name: 'p.harness' },
      { folder: 'workspace', dir: '.', name: 'w.harness' },
      { folder: 'workspace', dir: '.', name: 'x.harness' },
      { folder: 'user', dir: '/g/harnesses', name: 'u.harness' },
    ]);
    expect(exec.mock.calls.map(([cmd]) => cmd)).toContain(WORKSPACE_FIND);
  });

  /** A name from `find` that is not plain `.harness` text is dropped, like in the other folders. */
  it('a bad name from find is dropped', async () => {
    const { host } = fakeHost({ projectLs: '', workspaceLs: './ok.harness\n./b;rm.harness\n./notes.md\nbare.harness.txt\n' });
    expect(await listHarnessFiles(host)).toEqual([{ folder: 'workspace', dir: '.', name: 'ok.harness' }]);
  });

  /** A `find` that ends with a non-zero exit code gives no root entries. */
  it('a failed find gives no root entries', async () => {
    const { host } = fakeHost({ projectLs: 'p.harness\n', workspaceLs: './w.harness\n', workspaceExit: 1 });
    expect(await listHarnessFiles(host)).toEqual([{ folder: 'project', dir: '.nimbalyst/harnesses', name: 'p.harness' }]);
  });

  /** A name that sits in the root and in the project folder gives two entries. */
  it('the same name in the root and the project folder gives two entries', async () => {
    const { host } = fakeHost({ projectLs: 'team.harness\n', workspaceLs: './team.harness\n' });
    const files = await listHarnessFiles(host);
    expect(files.map((file) => file.folder)).toEqual(['project', 'workspace']);
  });
});

/** Checks the absolute path of a harness file. */
describe('harnessFilePath', () => {
  /** A relative folder joins with the workspace; an absolute folder stands alone. */
  it('gives the absolute path for the three folder kinds', () => {
    const project: HarnessFileRef = { folder: 'project', dir: '.nimbalyst/harnesses', name: 'a.harness' };
    const workspace: HarnessFileRef = { folder: 'workspace', dir: '.', name: 'b.harness' };
    const user: HarnessFileRef = { folder: 'user', dir: '/g/harnesses', name: 'c.harness' };
    expect(harnessFilePath('/ws', project)).toBe('/ws/.nimbalyst/harnesses/a.harness');
    expect(harnessFilePath('/ws', workspace)).toBe('/ws/b.harness');
    expect(harnessFilePath('/ws', user)).toBe('/g/harnesses/c.harness');
  });
});

/** Checks that a harness file is read with a safe shell command. */
describe('readHarnessFile', () => {
  /** The path sits in single quotes after `--`, and a failed `cat` rejects. */
  it('readHarnessFile runs cat with the path in single quotes and rejects on a non-zero exit', async () => {
    const ok = fakeHost({ fileText: 'phases: [a]\n' });
    const ref = { folder: 'user' as const, dir: '/g/harnesses', name: 'team.harness' };
    expect(await readHarnessFile(ok.host, ref)).toBe('phases: [a]\n');
    expect(ok.exec).toHaveBeenCalledWith("cat -- '/g/harnesses/team.harness'");

    const failing = { exec: vi.fn(async () => execResult('', 1)) };
    await expect(readHarnessFile(failing, ref)).rejects.toThrow();
  });

  /** A root file has the folder `.`; `cat` runs in the workspace folder, so the path is the bare name. */
  it('readHarnessFile reads a workspace root file by its bare name', async () => {
    const { host, exec } = fakeHost({ fileText: 'phases: [a]\n' });
    const ref = { folder: 'workspace' as const, dir: '.', name: 'team.harness' };
    expect(await readHarnessFile(host, ref)).toBe('phases: [a]\n');
    expect(exec).toHaveBeenCalledWith("cat -- 'team.harness'");
  });
});

/** Checks that unsafe file names and folders never reach the shell. */
describe('readHarnessFile guard', () => {
  /** A name that is not plain `.harness` text never reaches the shell. */
  it('a bad name throws and exec does not run', async () => {
    const { host, exec } = fakeHost();
    const ref = { folder: 'project' as const, dir: '.nimbalyst/harnesses', name: 'x;y.harness' };
    await expect(readHarnessFile(host, ref)).rejects.toThrow('not allowed');
    expect(exec).not.toHaveBeenCalled();
  });

  /** A single quote in the folder would break out of the quotes, so the read is refused. */
  it('a single quote in the folder throws and exec does not run', async () => {
    const { host, exec } = fakeHost();
    const ref = { folder: 'user' as const, dir: "/g'x/harnesses", name: 'team.harness' };
    await expect(readHarnessFile(host, ref)).rejects.toThrow('not allowed');
    expect(exec).not.toHaveBeenCalled();
  });
});

/** Checks the dry run panel on screen: its states, limits and queries. */
describe('DryRunPanel', () => {
  /** U16: zero sessions must read as "no sessions", not as "all clear". */
  it('no sessions gives the empty state', async () => {
    const { host } = fakeHost({ query: () => [] });
    const container = await renderAndRun(host);
    await waitFor(() => expect(summaryText(container)).toBe('No sessions found'));
  });

  /** The number of sessions has a ceiling of 200, whatever the user types. */
  it('N is capped at 200', async () => {
    const { host, query } = fakeHost({ query: () => [] });
    render(<DryRunPanel host={host} />);
    await screen.findByLabelText('Harness file');
    fireEvent.change(screen.getByLabelText('Sessions to check'), { target: { value: '500' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(query).toHaveBeenCalledWith(SESSIONS_SQL, ['/ws', 200]));
  });

  /** The panel asks for the messages of each Claude Code session, and only those. */
  it('queries the messages once for each Claude Code session with the limit 5000', async () => {
    const { host, query } = fakeHost({
      query: (sql) =>
        sql === SESSIONS_SQL
          ? [
              { id: 's1', title: 'A', provider: 'claude-code', created_at: '2026-11-20T10:00:00Z' },
              { id: 's2', title: 'B', provider: 'codex', created_at: '2026-11-20T11:00:00Z' },
              { id: 's3', title: 'C', provider: 'claude-code', created_at: '2026-11-20T12:00:00Z' },
            ]
          : [],
    });
    const container = await renderAndRun(host);
    await waitFor(() => expect(summaryText(container)).toBe('Checked 2 sessions — 0 rule hits, 0 at wall deny'));
    const messageCalls = query.mock.calls.filter(([sql]) => sql === MESSAGES_SQL).map(([, params]) => params);
    expect(messageCalls).toEqual([
      ['s1', 5000],
      ['s3', 5000],
    ]);
  });

  /** A row shows the session; a click opens the transcript, or shows the id without the host component. */
  it('a session row click shows the transcript, or the session id when components is missing', async () => {
    const Transcript = vi.fn((props: { sessionId: string }) => <div className="stub-transcript" data-session-id={props.sessionId} />);
    const withComponent = fakeHost({ query: oneSessionRows, transcript: Transcript });
    const first = await renderAndRun(withComponent.host);
    const row = await waitFor(() => {
      const found = first.querySelector<HTMLElement>('tr[data-session-id="s1"]');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(first.querySelector('.stub-transcript')).toBeNull();
    fireEvent.click(row);
    expect(first.querySelector('.stub-transcript')?.getAttribute('data-session-id')).toBe('s1');
    expect(Transcript.mock.calls[Transcript.mock.calls.length - 1]?.[0]).toEqual({ sessionId: 's1' });
    cleanup();

    const withoutComponent = fakeHost({ query: oneSessionRows });
    const second = await renderAndRun(withoutComponent.host);
    const plainRow = await waitFor(() => {
      const found = second.querySelector<HTMLElement>('tr[data-session-id="s1"]');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(plainRow.querySelector('.dry-run-session-id')).toBeNull();
    fireEvent.click(plainRow);
    expect(plainRow.querySelector('.dry-run-session-id')?.textContent).toBe('s1');
  });

  /** A failed query must show on the screen, not only in the console. */
  it('a failed query shows its message', async () => {
    const { host } = fakeHost({
      query: () => {
        throw new Error('no such table: ai_sessions');
      },
    });
    await renderAndRun(host);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('no such table: ai_sessions');
  });

  /** The picker tells the user where to put a file, and warns about Windows. */
  it('the empty picker shows the Windows note', async () => {
    const { host } = fakeHost({ lsExit: 1 });
    const { container } = render(<DryRunPanel host={host} />);
    await waitFor(() => expect(container.querySelector('.dry-run-empty-picker')?.textContent).toBe(EMPTY_PICKER));
  });

  /** Sessions of another provider must show as a note, not as "No sessions found". */
  it('shows a note for sessions skipped by provider and not the empty state', async () => {
    const { host } = fakeHost({
      query: (sql) =>
        sql === SESSIONS_SQL
          ? [1, 2, 3].map((n) => ({ id: `c${n}`, title: `C${n}`, provider: 'codex', created_at: '2026-11-20T10:00:00Z' }))
          : [],
    });
    const container = await renderAndRun(host);
    await waitFor(() => expect(container.querySelector('.dry-run-summary')).not.toBeNull());
    expect(summaryText(container)).toBe('No Claude Code sessions to check');
    expect(notesText(container)).toContain('3 codex sessions not checked: only Claude Code transcripts are read');
  });

  /** Run, then pick another file: the old summary, notes, table and open transcript must go. */
  it('picking another file clears the old result', async () => {
    const Transcript = (props: { sessionId: string }) => <div className="stub-transcript" data-session-id={props.sessionId} />;
    const { host } = fakeHost({ projectLs: 'a.harness\nb.harness\n', query: oneSessionRows, transcript: Transcript });
    const container = await renderAndRun(host);
    const row = await waitFor(() => {
      const found = container.querySelector<HTMLElement>('tr.dry-run-row');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(summaryText(container)).toBe('Checked 1 session — 1 rule hit, 1 at wall deny');
    fireEvent.click(row);
    expect(container.querySelector('.stub-transcript')).not.toBeNull();

    fireEvent.change(screen.getByLabelText('Harness file'), { target: { value: '1' } });
    await waitFor(() => expect(summaryText(container)).toBeUndefined());
    expect(container.querySelectorAll('tr.dry-run-row')).toHaveLength(0);
    expect(container.querySelector('.stub-transcript')).toBeNull();
  });

  /** Run, then pick another role: the old result belongs to the old role, so it must go. */
  it('picking another role clears the old result', async () => {
    const Transcript = (props: { sessionId: string }) => <div className="stub-transcript" data-session-id={props.sessionId} />;
    const { host } = fakeHost({ fileText: ROLE_HARNESS_TEXT, query: oneSessionRows, transcript: Transcript });
    const container = await renderAndRun(host);
    await waitFor(() => expect(summaryText(container)).toBe('Checked 1 session — 0 rule hits, 0 at wall deny'));
    await screen.findByRole('option', { name: 'builder' });

    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'builder' } });
    await waitFor(() => expect(summaryText(container)).toBeUndefined());
    expect(notesText(container)).toBe('');
    expect(container.querySelectorAll('tr.dry-run-row')).toHaveLength(0);
  });

  /**
   * A pick while a run is in flight drops that run: its late answer must not show under
   * the new pick, and the Run button must work again at once.
   */
  it('a file pick during a run drops the late result and enables Run', async () => {
    let release: (rows: unknown[]) => void = () => {};
    const gate = new Promise<unknown[]>((resolve) => {
      release = resolve;
    });
    const { host, query } = fakeHost({
      projectLs: 'a.harness\nb.harness\n',
      query: (sql) => (sql === SESSIONS_SQL ? gate : oneSessionRows(sql)),
    });
    const container = await renderAndRun(host);
    const run = screen.getByRole('button', { name: 'Run' }) as HTMLButtonElement;
    await waitFor(() => expect(query).toHaveBeenCalledWith(SESSIONS_SQL, ['/ws', 20]));
    expect(run.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('Harness file'), { target: { value: '1' } });
    await waitFor(() => expect(run.disabled).toBe(false));

    await act(async () => {
      release(oneSessionRows(SESSIONS_SQL));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(summaryText(container)).toBeUndefined();
    expect(container.querySelectorAll('tr.dry-run-row')).toHaveLength(0);
    expect(run.disabled).toBe(false);
  });

  /**
   * The run checks one session at a time: each check gets the rows of one session only,
   * and the joined result equals one check of all rows at once.
   */
  it('checks each session alone and the joined result equals the all-at-once result', async () => {
    const sessionRows = [
      { id: 's1', title: 'A', provider: 'claude-code', created_at: '2026-11-20T10:00:00Z' },
      { id: 's2', title: 'B', provider: 'codex', created_at: '2026-11-20T11:00:00Z' },
      { id: 's3', title: 'C', provider: 'claude-code', created_at: '2026-11-20T12:00:00Z' },
      { id: 's4', title: 'D', provider: 'claude-code', created_at: '2026-11-20T13:00:00Z' },
    ];
    const row = (id: number, sessionId: string, content: string) => ({
      id,
      session_id: sessionId,
      created_at: '2026-11-20T10:00:01Z',
      hidden: 0,
      content,
    });
    const rowsBySession: Record<string, unknown[]> = {
      s1: [row(1, 's1', bashMessage('git push --force')), row(2, 's1', 'not json')],
      s3: [row(3, 's3', bashMessage('git push --force')), row(4, 's3', bashMessage('ls'))],
      s4: [row(5, 's4', bashMessage('git push -f origin x'))],
    };
    const harnessText = `harness: mixed
version: 1
roles:
  builder: {}
rules:
  - id: builder-no-ls
    when: before-tool
    then: deny
    strength: wall
    reason: Builders do not list.
    if:
      tool: Bash
      command: '^ls'
      role: [builder]
  - id: no-force-push
    when: before-tool
    then: deny
    strength: wall
    reason: No force push.
    if:
      tool: Bash
      command: 'git push.*(--force|-f)'
`;
    const { host, query } = fakeHost({
      fileText: harnessText,
      query: (sql, params) => (sql === SESSIONS_SQL ? sessionRows : (rowsBySession[String((params ?? [])[0])] ?? [])),
    });

    const allRows = Object.values(rowsBySession).flat() as Parameters<typeof checkPastCalls>[0]['messages'];
    const expected = checkPastCalls(
      { sessions: sessionRows, messages: allRows },
      parseHarness(harnessText).harness!,
      { workspaceRoot: '/ws', messageLimit: 5000 },
    );
    expect(expected.rows).toHaveLength(3);
    expect(Object.keys(expected.skippedRules)).toEqual(['builder-no-ls']);
    vi.mocked(checkPastCalls).mockClear();

    const container = await renderAndRun(host);
    await waitFor(() => expect(summaryText(container)).toBe(summaryLine(expected)));
    expect(summaryText(container)).toBe('Checked 3 sessions — 3 rule hits, 3 at wall deny');
    expect(container.querySelectorAll('tr.dry-run-row')).toHaveLength(expected.rows.length);
    expect(notesText(container)).toBe(
      [
        '1 codex session not checked: only Claude Code transcripts are read',
        '1 message could not be read',
        'builder-no-ls: 1 call not checked — no role is chosen',
      ].join('\n'),
    );

    const messageQueries = query.mock.calls.filter(([sql]) => sql === MESSAGES_SQL).map(([, params]) => params);
    expect(messageQueries).toEqual([
      ['s1', 5000],
      ['s3', 5000],
      ['s4', 5000],
    ]);
    const checks = vi.mocked(checkPastCalls).mock.calls.map(([input]) => input);
    expect(checks).toHaveLength(sessionRows.length);
    for (const input of checks) {
      expect(input.sessions).toHaveLength(1);
      for (const message of input.messages) expect(message.session_id).toBe(input.sessions[0].id);
    }
  });

  /** A message that is not JSON shows as a note, with the right singular and plural. */
  it('shows a note for messages that could not be read', async () => {
    const rows = (bad: number) => (sql: string) =>
      sql === SESSIONS_SQL
        ? [{ id: 's1', title: 'A', provider: 'claude-code', created_at: '2026-11-20T10:00:00Z' }]
        : Array.from({ length: bad }, (_, i) => ({
            id: i + 1,
            session_id: 's1',
            created_at: '2026-11-20T10:00:01Z',
            hidden: 0,
            content: 'not json',
          }));
    const two = await renderAndRun(fakeHost({ query: rows(2) }).host);
    await waitFor(() => expect(notesText(two)).toContain('2 messages could not be read'));
    cleanup();
    const one = await renderAndRun(fakeHost({ query: rows(1) }).host);
    await waitFor(() => expect(notesText(one)).toContain('1 message could not be read'));
  });

  /** The skip note names the rule, the count and the reason; a chosen role reaches the checker. */
  it('shows the skipped-rule note, and the chosen role turns the call into a hit', async () => {
    const { host } = fakeHost({ fileText: ROLE_HARNESS_TEXT, query: oneSessionRows });
    const container = await renderAndRun(host);
    await waitFor(() =>
      expect(notesText(container)).toContain('builder-no-force-push: 1 call not checked — no role is chosen'),
    );
    expect(container.querySelectorAll('tr.dry-run-row')).toHaveLength(0);
    cleanup();

    const second = fakeHost({ fileText: ROLE_HARNESS_TEXT, query: oneSessionRows });
    const { container: root } = render(<DryRunPanel host={second.host} />);
    await screen.findByRole('option', { name: 'builder' });
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'builder' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(root.querySelectorAll('tr.dry-run-row')).toHaveLength(1));
    expect(notesText(root)).toBe('');
  });

  /** A session that reaches the message limit gets a note. */
  it('shows the truncated-session note', async () => {
    const { host } = fakeHost({
      query: (sql) =>
        sql === SESSIONS_SQL
          ? [{ id: 's1', title: 'A', provider: 'claude-code', created_at: '2026-11-20T10:00:00Z' }]
          : Array.from({ length: 5000 }, (_, i) => ({
              id: i + 1,
              session_id: 's1',
              created_at: '2026-11-20T10:00:01Z',
              hidden: 1,
              content: '{}',
            })),
    });
    const container = await renderAndRun(host);
    await waitFor(() =>
      expect(notesText(container)).toContain('1 session reached the 5000-message limit; later messages were not checked'),
    );
  });

  /** An empty number field means the default of 20, not 1. */
  it('an empty N field uses the default of 20', async () => {
    const { host, query } = fakeHost({ query: () => [] });
    render(<DryRunPanel host={host} />);
    await screen.findByLabelText('Harness file');
    fireEvent.change(screen.getByLabelText('Sessions to check'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(query).toHaveBeenCalledWith(SESSIONS_SQL, ['/ws', 20]));
  });

  /** A good file picked after a bad one clears the old error. */
  it('picking a good file clears the error of the bad file', async () => {
    const { host } = fakeHost({
      projectLs: 'bad.harness\ngood.harness\n',
      cat: (cmd) => (cmd.includes('bad.harness') ? execResult('', 1) : execResult(HARNESS_TEXT)),
    });
    render(<DryRunPanel host={host} />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('bad.harness');
    fireEvent.change(screen.getByLabelText('Harness file'), { target: { value: '1' } });
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  /** The panel opens on the file that `presetFile` names, and Run reads that file. */
  it('presetFile selects its entry and Run reads that file', async () => {
    const { host, exec } = fakeHost({ projectLs: 'a.harness\nb.harness\n' });
    const presetFile: HarnessFileRef = { folder: 'project', dir: '.nimbalyst/harnesses', name: 'b.harness' };
    render(<DryRunPanel host={host} presetFile={presetFile} />);
    const picker = (await screen.findByLabelText('Harness file')) as HTMLSelectElement;
    expect(picker.value).toBe('1');
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(exec).toHaveBeenCalledWith("cat -- '.nimbalyst/harnesses/b.harness'"));
    expect(exec).not.toHaveBeenCalledWith("cat -- '.nimbalyst/harnesses/a.harness'");
  });

  /** A preset that is not in the list falls back to the first entry. */
  it('a presetFile that is not in the list selects the first entry', async () => {
    const { host } = fakeHost({ projectLs: 'a.harness\nb.harness\n' });
    const presetFile: HarnessFileRef = { folder: 'workspace', dir: '.', name: 'gone.harness' };
    render(<DryRunPanel host={host} presetFile={presetFile} />);
    expect(((await screen.findByLabelText('Harness file')) as HTMLSelectElement).value).toBe('0');
  });

  /** A new presetFile moves the picker and drops the old result. */
  it('a new presetFile moves the picker and clears the result', async () => {
    const { host } = fakeHost({ projectLs: 'a.harness\nb.harness\nc.harness\n', query: oneSessionRows });
    const dir = '.nimbalyst/harnesses';
    const { container, rerender } = render(<DryRunPanel host={host} presetFile={{ folder: 'project', dir, name: 'b.harness' }} />);
    const picker = (await screen.findByLabelText('Harness file')) as HTMLSelectElement;
    expect(picker.value).toBe('1');
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(summaryText(container)).toBe('Checked 1 session — 1 rule hit, 1 at wall deny'));

    rerender(<DryRunPanel host={host} presetFile={{ folder: 'project', dir, name: 'c.harness' }} />);
    await waitFor(() => expect(picker.value).toBe('2'));
    await waitFor(() => expect(summaryText(container)).toBeUndefined());
    expect(container.querySelectorAll('tr.dry-run-row')).toHaveLength(0);
  });

  /** A pick in the select box wins until `presetFile` names another file. */
  it('a user pick wins until presetFile changes again', async () => {
    const { host } = fakeHost({ projectLs: 'a.harness\nb.harness\nc.harness\n' });
    const dir = '.nimbalyst/harnesses';
    const { rerender } = render(<DryRunPanel host={host} presetFile={{ folder: 'project', dir, name: 'b.harness' }} />);
    const picker = (await screen.findByLabelText('Harness file')) as HTMLSelectElement;
    fireEvent.change(picker, { target: { value: '0' } });
    expect(picker.value).toBe('0');

    // The same file in a new object is not a change.
    rerender(<DryRunPanel host={host} presetFile={{ folder: 'project', dir, name: 'b.harness' }} />);
    expect(picker.value).toBe('0');

    rerender(<DryRunPanel host={host} presetFile={{ folder: 'project', dir, name: 'c.harness' }} />);
    await waitFor(() => expect(picker.value).toBe('2'));
  });

  /** A skipped user folder shows its reason, and the Windows note stays away. */
  it('a base path with a single quote shows the skip reason instead of the Windows note', async () => {
    const { host } = fakeHost({ globalBase: "/Users/O'Brien", projectLs: '' });
    const { container } = render(<DryRunPanel host={host} />);
    await waitFor(() => expect(container.querySelector('.dry-run-empty-picker')).not.toBeNull());
    const text = container.querySelector('.dry-run-empty-picker')?.textContent ?? '';
    expect(text).toContain('single quote');
    expect(text).not.toContain('Windows');
  });
});
