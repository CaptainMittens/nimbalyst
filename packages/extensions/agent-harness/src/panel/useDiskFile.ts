/**
 * Keeps the text of one file on screen in step with the file on disk.
 *
 * The panel host has no file watch call, so the panel cannot hear that another tool
 * changed the file. This hook solves that in two ways. It reads the file again when the
 * window gains focus, and it reads the file again when the caller asks (`reload`). A save
 * is careful too: it reads the disk first, and when the disk text is not the text the
 * hook saw last time, an outside tool changed the file. The hook then shows the disk text
 * and writes nothing, so a save never overwrites an outside change without a word.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { HarnessFileService } from './fileService';

/** The notice that shows when a save found an outside change and wrote nothing. */
export const OUTSIDE_CHANGE_SAVE_NOTICE = 'The file changed on disk, so the panel shows the disk text. Your last edit was not saved.';

/** The notice that shows when a re-read found an outside change and the panel took the new text. */
export const OUTSIDE_CHANGE_RELOAD_NOTICE = 'The file changed on disk. The panel shows the new text.';

/** What the hook gives to the panel: the text, the state of the read and the save, and two actions. */
export interface DiskFile {
  /** The newest text on screen. Empty before the first read ends. */
  text: string;
  /** True from the start of a read until the read ends. */
  isLoading: boolean;
  /** The error of the first read of the file, or null. */
  loadError: Error | null;
  /** The message of a failed save or a failed re-read, or null. */
  saveError: string | null;
  /** A plain sentence about an outside change, or null. An edit clears it. */
  notice: string | null;
  /** Takes the new text, shows it at once and saves it. */
  edit: (next: string) => void;
  /** Reads the file again. Does nothing while a save runs or when no file is picked. */
  reload: () => void;
}

/**
 * Turns anything that was thrown into a plain message.
 *
 * Args:
 *     error::unknown
 *         The thrown value.
 *
 * Returns:
 *     string
 *         The message of an `Error`, or the value turned into text.
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Loads one file, shows its text, saves edits, and watches for outside changes.
 *
 * Args:
 *     files::HarnessFileService
 *         The file service that reads and writes at absolute paths.
 *     path::string | null
 *         The absolute path of the file, or null when no file is picked.
 *
 * Returns:
 *     DiskFile
 *         The text and states of the file, and the `edit` and `reload` actions.
 */
export function useDiskFile(files: HarnessFileService, path: string | null): DiskFile {
  const [text, setText] = useState('');
  const [isLoading, setIsLoading] = useState(path !== null);
  const [loadError, setLoadError] = useState<Error | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  /** The newest text on screen. A ref, so a save loop sees an edit made while it runs. */
  const textRef = useRef('');
  /** The text the disk held when the hook last read or wrote it. */
  const diskRef = useRef('');
  /**
   * The generation number of the file whose save loop runs, or null when no loop runs.
   * A save of an older file does not block the file on screen now.
   */
  const savingRef = useRef<number | null>(null);
  /** A counter that grows on each path change. An answer from an older number is dropped. */
  const generation = useRef(0);

  // Load the file when the path or the service changes.
  useEffect(() => {
    generation.current += 1;
    const mine = generation.current;
    textRef.current = '';
    diskRef.current = '';
    setText('');
    setLoadError(null);
    setSaveError(null);
    setNotice(null);
    if (path === null) {
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    files.readFile(path).then(
      (onDisk) => {
        if (generation.current !== mine) return;
        textRef.current = onDisk;
        diskRef.current = onDisk;
        setText(onDisk);
        setIsLoading(false);
      },
      (error: unknown) => {
        if (generation.current !== mine) return;
        setLoadError(error instanceof Error ? error : new Error(String(error)));
        setIsLoading(false);
      },
    );
  }, [files, path]);

  /** Reads the file again and takes the disk text when an outside tool changed it. */
  const reload = useCallback((): void => {
    if (path === null || savingRef.current === generation.current) return;
    const mine = generation.current;
    files.readFile(path).then(
      (onDisk) => {
        if (generation.current !== mine || savingRef.current === mine || onDisk === diskRef.current) return;
        diskRef.current = onDisk;
        textRef.current = onDisk;
        setText(onDisk);
        setSaveError(null);
        setNotice(OUTSIDE_CHANGE_RELOAD_NOTICE);
      },
      (error: unknown) => {
        if (generation.current !== mine) return;
        setSaveError(`Could not read the file again: ${messageOf(error)}`);
      },
    );
  }, [files, path]);

  // The host has no file watch, so a window focus is the sign to look at the disk again.
  useEffect(() => {
    window.addEventListener('focus', reload);
    return () => window.removeEventListener('focus', reload);
  }, [reload]);

  /**
   * Saves the newest text. Reads the disk first and writes nothing when an outside tool
   * changed the file. An edit made during a write gets a second write.
   */
  const save = useCallback(async (): Promise<void> => {
    if (path === null || savingRef.current === generation.current) return;
    const mine = generation.current;
    savingRef.current = mine;
    try {
      let sent: string;
      do {
        sent = textRef.current;
        const onDisk = await files.readFile(path);
        if (generation.current !== mine) return;
        if (onDisk !== diskRef.current) {
          // An outside tool changed the file: show the disk text and write nothing.
          diskRef.current = onDisk;
          textRef.current = onDisk;
          setText(onDisk);
          setNotice(OUTSIDE_CHANGE_SAVE_NOTICE);
          return;
        }
        await files.writeFile(path, sent);
        if (generation.current !== mine) return;
        diskRef.current = sent;
      } while (textRef.current !== sent);
      setSaveError(null);
    } catch (error) {
      if (generation.current === mine) setSaveError(messageOf(error));
    } finally {
      // Clear the flag only when it is still ours, so an old loop never clears a newer loop.
      if (savingRef.current === mine) savingRef.current = null;
    }
  }, [files, path]);

  /** Shows the new text at once, clears the notice, and starts a save. */
  const edit = useCallback(
    (next: string): void => {
      textRef.current = next;
      setText(next);
      setNotice(null);
      void save();
    },
    [save],
  );

  return { text, isLoading, loadError, saveError, notice, edit, reload };
}
