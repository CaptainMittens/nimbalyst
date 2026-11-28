/**
 * The dry run panel: checks the tool calls of past Claude Code sessions against a
 * harness file and lists the rule hits.
 *
 * The panel finds the harness files with `findHarnessFiles`, reads the chosen file
 * with `readHarnessFile` and parses it with `parseHarness`. It then asks the host
 * database for the newest sessions and for the messages of each Claude Code session,
 * one session at a time. It hands each session's rows to `checkPastCalls` before the
 * next query and joins the small results with `mergeResults`. Nothing is enforced by this panel. It only
 * reports what the harness would have caught.
 */
import { useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import type { PanelHost } from '@nimbalyst/extension-sdk';
import { checkPastCalls, mergeResults } from '../dryRun/check';
import type { DryRunResult } from '../dryRun/check';
import type { Evaluation } from '@nimbalyst/extension-sdk/harness';
import { MESSAGES_SQL, SESSIONS_SQL } from '../dryRun/sql';
import type { MessageRow, SessionRow } from '../dryRun/sql';
import { summaryLine } from '../dryRun/summary';
import { parseHarness } from '../schema';
import type { Harness } from '../schema';
import { findHarnessFiles, readHarnessFile } from './harnessFiles';
import type { HarnessFileRef } from './harnessFiles';

/** The text above the panel that says no rule is enforced yet. */
const BANNER = 'Not enforced yet — this harness is a draft until enforcement ships.';

/** The text shown when the picker finds no harness file. */
const EMPTY_PICKER = 'No harness files found. Add one to .nimbalyst/harnesses/.';

/** The extra text when no folder was skipped: the shell commands of the picker fail on Windows. */
const WINDOWS_NOTE = ' On Windows the picker does not work in this version.';

/** The summary when every session was left out because of its provider. */
const NO_CLAUDE_SESSIONS = 'No Claude Code sessions to check';

/** How many sessions a run checks when the user types nothing. */
const DEFAULT_SESSIONS = 20;

/** The most sessions a run can check. */
const MAX_SESSIONS = 200;

/** The most messages the panel reads for one session. */
const MESSAGE_LIMIT = 5000;

/**
 * The `why` values of the checker. `evaluate.ts` does not export this union, so it is
 * taken from the exported `Evaluation` type. A new `why` value there fails the type
 * check of `SKIP_REASON` until a reason is added.
 */
type SkipWhy = Evaluation['skipped'][number]['why'];

/** Why a rule was skipped, in words for the note. The keys are the `why` values of the checker. */
const SKIP_REASON: Record<SkipWhy, string> = {
  'phase not known': 'past sessions have no phase',
  'role not known': 'no role is chosen',
  'rule has no condition': 'the rule has no condition',
};

/**
 * Turns the text in the number field into a session count between 1 and 200.
 * An empty field, or text that is not a number, gives the default of 20.
 *
 * Args:
 *     text::string
 *         What the user typed.
 *
 * Returns:
 *     number
 *         The count to use.
 */
function sessionCount(text: string): number {
  if (text.trim() === '') return DEFAULT_SESSIONS;
  const n = Math.floor(Number(text));
  if (!Number.isFinite(n)) return DEFAULT_SESSIONS;
  return Math.min(MAX_SESSIONS, Math.max(1, n));
}

/**
 * Makes a short text for an error, so the panel can show it.
 *
 * Args:
 *     error::unknown
 *         The thrown value.
 *
 * Returns:
 *     string
 *         The message of an `Error`, else the value as text.
 */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Reads and parses one harness file. A file with errors cannot be checked, so the
 * first error goes into the message.
 *
 * Args:
 *     host::Pick<PanelHost, 'exec'>
 *         The host that runs `cat`.
 *     ref::HarnessFileRef
 *         The file to read.
 *
 * Returns:
 *     Promise<Harness>
 *         The typed harness. The promise rejects when `cat` fails, when the file is
 *         empty, or when the file has an error.
 */
async function loadHarness(host: Pick<PanelHost, 'exec'>, ref: HarnessFileRef): Promise<Harness> {
  const { harness, errors } = parseHarness(await readHarnessFile(host, ref));
  if (errors.length > 0) {
    const first = errors[0];
    const where = first.line === null ? '' : `line ${first.line}: `;
    throw new Error(`${ref.name} has an error, so it cannot be checked. ${where}${first.message}`);
  }
  if (harness === null) throw new Error(`${ref.name} is empty, so it cannot be checked.`);
  return harness;
}

/**
 * Finds the place of one file in the file list, so the picker can select it.
 *
 * Args:
 *     files::HarnessFileRef[]
 *         The list that the picker shows.
 *     preset::HarnessFileRef | undefined
 *         The file the caller wants selected. Two files are the same when the folder
 *         kind, the folder path and the name are all equal.
 *
 * Returns:
 *     number
 *         The index of the file, or 0 when there is no preset or it is not in the list.
 */
function presetIndex(files: HarnessFileRef[], preset: HarnessFileRef | undefined): number {
  if (!preset) return 0;
  const found = files.findIndex((f) => f.folder === preset.folder && f.dir === preset.dir && f.name === preset.name);
  return found === -1 ? 0 : found;
}

/**
 * Counts the sessions that the run left out because they are not Claude Code sessions.
 *
 * Args:
 *     result::DryRunResult
 *         The result of `checkPastCalls`.
 *
 * Returns:
 *     number
 *         The sum over all other providers.
 */
function skippedSessionCount(result: DryRunResult): number {
  return Object.values(result.skippedByProvider).reduce((sum, n) => sum + n, 0);
}

/**
 * Makes the notes about what the run could not check: the sessions of other
 * providers, the messages that could not be read, the skipped rules and the sessions
 * that were cut at the message limit.
 *
 * Args:
 *     result::DryRunResult
 *         The result of `checkPastCalls`.
 *
 * Returns:
 *     string[]
 *         One note per line. Empty when nothing was skipped.
 */
function notesOf(result: DryRunResult): string[] {
  const notes: string[] = [];
  for (const [provider, count] of Object.entries(result.skippedByProvider)) {
    if (count > 0) {
      notes.push(`${count} ${provider} ${count === 1 ? 'session' : 'sessions'} not checked: only Claude Code transcripts are read`);
    }
  }
  if (result.unreadableRows > 0) {
    const n = result.unreadableRows;
    notes.push(`${n} ${n === 1 ? 'message' : 'messages'} could not be read`);
  }
  for (const [ruleId, { why, count }] of Object.entries(result.skippedRules)) {
    const calls = count === 1 ? 'call' : 'calls';
    const reason = (SKIP_REASON as Record<string, string | undefined>)[why] ?? why;
    notes.push(`${ruleId}: ${count} ${calls} not checked — ${reason}`);
  }
  const cut = result.truncatedSessions.length;
  if (cut > 0) {
    const sessions = cut === 1 ? 'session reached' : 'sessions reached';
    notes.push(`${cut} ${sessions} the ${MESSAGE_LIMIT}-message limit; later messages were not checked`);
  }
  return notes;
}

/**
 * The dry run panel.
 *
 * Args:
 *     props::{ host: PanelHost; presetFile?: HarnessFileRef }
 *         `host` is the panel host from Nimbalyst. It gives the workspace path, the
 *         shell (`exec`), the database (`data.query`), the global folder (`files`)
 *         and, when the extension has the permission, the session transcript
 *         component (`components`). `presetFile` is the file the picker should
 *         select. When the file is not in the list, the picker selects the first
 *         entry. When `presetFile` changes to a different file, the picker follows
 *         it and the old result goes away. A file the user picks in the select box
 *         wins until `presetFile` changes again.
 *
 * Returns:
 *     JSX.Element
 *         The panel with the banner, the controls, the summary line, the notes and
 *         the rows. A click on a row opens the transcript of that session in a side
 *         pane, or shows the session id when the host has no transcript component.
 */
export function DryRunPanel(props: { host: PanelHost; presetFile?: HarnessFileRef }): JSX.Element {
  const { host, presetFile } = props;
  const [files, setFiles] = useState<HarnessFileRef[] | null>(null);
  const [skippedFolder, setSkippedFolder] = useState<string | null>(null);
  const [picked, setPicked] = useState(0);
  const [count, setCount] = useState(String(DEFAULT_SESSIONS));
  const [roles, setRoles] = useState<string[]>([]);
  const [role, setRole] = useState('');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<DryRunResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openSession, setOpenSession] = useState<string | null>(null);
  // The number of the newest run. A pick of a file or a role starts a new number, so the
  // answer of an older run that is still in flight is dropped.
  const runId = useRef(0);
  // The newest `presetFile`, so the file list load (which runs once) reads the current one.
  const presetRef = useRef(presetFile);
  presetRef.current = presetFile;
  // The file name of the preset that the picker already follows. A new object with the
  // same folder, path and name is not a change.
  const presetKey = presetFile ? `${presetFile.folder}\n${presetFile.dir}\n${presetFile.name}` : null;
  const appliedPresetKey = useRef(presetKey);

  /**
   * Drops the result on screen and any run still in flight. The file picker and the
   * role picker call it, because the result belongs to the old choice. The Run button
   * works again at once. The picker handlers call it, not the effect that reads the
   * file: that effect also runs when the file list first loads, and a Run click that
   * comes just before it would lose its result.
   */
  function discardResult(): void {
    runId.current += 1;
    setRunning(false);
    setResult(null);
    setOpenSession(null);
  }

  // Find the harness files once, when the panel opens.
  useEffect(() => {
    let live = true;
    findHarnessFiles(host)
      .then((found) => {
        if (!live) return;
        setFiles(found.files);
        setPicked(presetIndex(found.files, presetRef.current));
        setSkippedFolder(found.skipped);
      })
      .catch((e: unknown) => {
        if (!live) return;
        setError(`Could not list the harness files: ${errorText(e)}`);
        setFiles([]);
      });
    return () => {
      live = false;
    };
  }, [host]);

  // Follow a new `presetFile`: select its entry and drop the old result, like the file
  // picker does. The effect runs only when the preset changes, so a pick of the user
  // stays until then. A preset that arrives before the list loads is read by the load.
  useEffect(() => {
    if (presetKey === appliedPresetKey.current) return;
    appliedPresetKey.current = presetKey;
    if (presetKey === null || files === null) return;
    setPicked(presetIndex(files, presetFile));
    discardResult();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presetKey]);

  const chosen = files?.[picked];

  // Read the chosen file to fill the role picker.
  useEffect(() => {
    let live = true;
    setError(null);
    setRole('');
    setRoles([]);
    if (!chosen) return undefined;
    loadHarness(host, chosen)
      .then((harness) => {
        if (live) setRoles(Object.keys(harness.roles ?? {}));
      })
      .catch((e: unknown) => {
        if (live) setError(errorText(e));
      });
    return () => {
      live = false;
    };
  }, [host, chosen]);

  /**
   * Runs the dry run: reads the file, asks for the sessions, then asks for the messages
   * of one session at a time and checks them before the next query. Only one session's
   * messages are in memory at once. The small results join into one. Any failure goes
   * into the error line. When the user picks another file or role during the run, the
   * answer is dropped.
   */
  async function run(): Promise<void> {
    if (!chosen || running) return;
    const n = sessionCount(count);
    setCount(String(n));
    const mine = ++runId.current;
    setRunning(true);
    setError(null);
    setResult(null);
    setOpenSession(null);
    try {
      const harness = await loadHarness(host, chosen);
      const sessions = await host.data.query<SessionRow>(SESSIONS_SQL, [host.workspacePath, n]);
      const options = {
        role: role === '' ? undefined : role,
        workspaceRoot: host.workspacePath,
        messageLimit: MESSAGE_LIMIT,
      };
      const parts: DryRunResult[] = [];
      for (const session of sessions) {
        if (mine !== runId.current) return;
        const messages =
          session.provider === 'claude-code'
            ? await host.data.query<MessageRow>(MESSAGES_SQL, [session.id, MESSAGE_LIMIT])
            : [];
        parts.push(checkPastCalls({ sessions: [session], messages }, harness, options));
      }
      if (mine === runId.current) setResult(mergeResults(parts));
    } catch (e) {
      if (mine === runId.current) setError(`The dry run failed: ${errorText(e)}`);
    } finally {
      if (mine === runId.current) setRunning(false);
    }
  }

  const Transcript = host.components?.SessionTranscript;
  const notes = result ? notesOf(result) : [];
  // `summaryLine` says "No sessions found" for zero checked sessions. That is wrong when
  // sessions exist and only their provider kept them out.
  const summary =
    result === null
      ? ''
      : result.sessionsChecked === 0 && skippedSessionCount(result) > 0
        ? NO_CLAUDE_SESSIONS
        : summaryLine(result);

  return (
    <div
      className="dry-run-panel select-text"
      style={{ display: 'flex', height: '100%', color: 'var(--nim-text)', background: 'var(--nim-bg)' }}
    >
      <div
        className="dry-run-main"
        style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 8, flex: 1, minWidth: 0, overflow: 'auto' }}
      >
        <div
          className="dry-run-banner"
          style={{ padding: '4px 8px', background: 'var(--nim-bg-secondary)', color: 'var(--nim-warning)' }}
        >
          {BANNER}
        </div>

        {files !== null && files.length === 0 && (
          <div className="dry-run-empty-picker" style={{ color: 'var(--nim-text-muted)' }}>
            {EMPTY_PICKER}
            {skippedFolder === null ? WINDOWS_NOTE : ` ${skippedFolder}`}
          </div>
        )}

        {files !== null && files.length > 0 && skippedFolder !== null && (
          <div className="dry-run-skipped-folder" style={{ color: 'var(--nim-text-muted)' }}>
            {skippedFolder}
          </div>
        )}

        {files !== null && files.length > 0 && (
          <div className="dry-run-controls" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <label>
              Harness file{' '}
              <select
                aria-label="Harness file"
                value={picked}
                onChange={(e) => {
                  setPicked(Number(e.target.value));
                  discardResult();
                }}
              >
                {files.map((file, i) => (
                  <option key={`${file.folder}:${file.name}`} value={i}>
                    {file.folder}: {file.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Sessions to check{' '}
              <input
                aria-label="Sessions to check"
                type="number"
                min={1}
                max={MAX_SESSIONS}
                value={count}
                onChange={(e) => setCount(e.target.value)}
                style={{ width: 64 }}
              />
            </label>
            <label>
              Role{' '}
              <select
                aria-label="Role"
                value={role}
                onChange={(e) => {
                  setRole(e.target.value);
                  discardResult();
                }}
              >
                <option value="">none</option>
                {roles.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className="dry-run-run" disabled={running} onClick={() => void run()}>
              Run
            </button>
          </div>
        )}

        {error !== null && (
          <div className="dry-run-error" role="alert" style={{ color: 'var(--nim-error)' }}>
            {error}
          </div>
        )}

        {result !== null && (
          <>
            <div className="dry-run-summary" style={{ fontWeight: 600 }}>
              {summary}
            </div>
            {notes.map((note) => (
              <div key={note} className="dry-run-note" style={{ color: 'var(--nim-text-muted)' }}>
                {note}
              </div>
            ))}
            {result.rows.length > 0 && (
              <table className="dry-run-rows" style={{ borderCollapse: 'collapse', width: '100%' }}>
                <thead>
                  <tr style={{ textAlign: 'left' }}>
                    <th>Session</th>
                    <th>Time</th>
                    <th>Tool</th>
                    <th>Call</th>
                    <th>Decision</th>
                    <th>Rule</th>
                    <th>Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {result.rows.map((row, i) => (
                    <tr
                      key={`${row.sessionId}:${row.createdAt}:${row.ruleId}:${i}`}
                      className="dry-run-row"
                      data-session-id={row.sessionId}
                      tabIndex={0}
                      onClick={() => setOpenSession(row.sessionId)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') setOpenSession(row.sessionId);
                      }}
                      style={{ cursor: 'pointer', borderTop: '1px solid var(--nim-border)' }}
                    >
                      <td>
                        {row.sessionTitle}
                        {!Transcript && openSession === row.sessionId && (
                          <div className="dry-run-session-id" style={{ color: 'var(--nim-text-muted)' }}>
                            {row.sessionId}
                          </div>
                        )}
                      </td>
                      <td>{row.createdAt}</td>
                      <td>{row.tool}</td>
                      <td style={{ fontFamily: 'monospace' }}>{row.detail}</td>
                      <td>{row.decision}</td>
                      <td>{row.ruleId}</td>
                      <td>{row.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </div>

      {Transcript && openSession !== null && (
        <aside
          className="dry-run-transcript"
          style={{ width: '40%', minWidth: 280, display: 'flex', flexDirection: 'column', borderLeft: '1px solid var(--nim-border)' }}
        >
          <button type="button" className="dry-run-transcript-close" onClick={() => setOpenSession(null)}>
            Close session
          </button>
          <Transcript sessionId={openSession} />
        </aside>
      )}
    </div>
  );
}
