import chokidar from 'chokidar';
import { logger } from '../../utils/logger';

/**
 * The outside help that the file watch needs. The caller supplies each piece, so the
 * watch itself knows nothing about sessions, the database or the screen.
 */
export type HarnessFileWatchDeps = {
  /** Returns the ids of the sessions that run now and use a harness. */
  getRunningHarnessedSessionIds(): string[];
  /**
   * Tells the watch whether the editor itself just saved this file. The watch
   * stays silent when this returns true, because that change is not a surprise.
   */
  isEditorSave(file: string): boolean;
  /** Adds one row to the transcript of one session. Returns when the row is saved. */
  writeRow(sessionId: string, level: 'warn' | 'log', text: string): Promise<void>;
  /** Shows one notice to the human. */
  notifyHuman(text: string): void;
};

/** The handle that `startHarnessFileWatch` returns. */
export type HarnessFileWatch = {
  /** Starts to watch one more file. Task 23 calls this when a harnessed session starts. */
  add(file: string): void;
  /** Stops all watching and frees the watcher. */
  stop(): void;
};

/**
 * Starts a watch on the protected harness files. When one of them changes outside
 * the editor, each running harnessed session gets one warning row and the human
 * gets one notice. The watch only warns. A running session never reloads its rules.
 *
 * The watch starts with no files. Call `add` for each file to watch.
 *
 * @param deps The outside help the watch needs (see `HarnessFileWatchDeps`).
 * @returns An object with `add` (watch one more file) and `stop` (stop all watching).
 * @throws Nothing. A failure to write one row is logged and does not stop the others.
 */
export function startHarnessFileWatch(deps: HarnessFileWatchDeps): HarnessFileWatch {
  const watcher = chokidar.watch([], {
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 200 },
  });

  const onFileEvent = (file: string): void => {
    if (deps.isEditorSave(file)) return;
    const text =
      `The protected harness file ${file} changed outside the editor. ` +
      'Running sessions keep their old rules until they restart.';
    for (const sessionId of deps.getRunningHarnessedSessionIds()) {
      warnSession(deps, sessionId, text);
    }
    deps.notifyHuman(text);
  };

  watcher.on('add', onFileEvent);
  watcher.on('change', onFileEvent);

  return {
    add(file: string): void {
      watcher.add(file);
    },
    stop(): void {
      watcher.close().catch((err: unknown) => {
        logger.main.warn('[harnessFileWatch] failed to close the watcher', err);
      });
    },
  };
}

/**
 * Writes the warning row for one session. A failure is logged and swallowed, so
 * one broken session does not stop the warning for the other sessions.
 */
function warnSession(deps: HarnessFileWatchDeps, sessionId: string, text: string): void {
  const logFailure = (err: unknown): void => {
    logger.main.warn(`[harnessFileWatch] failed to write the warning row for session ${sessionId}`, err);
  };
  try {
    deps.writeRow(sessionId, 'warn', text).catch(logFailure);
  } catch (err) {
    logFailure(err);
  }
}
