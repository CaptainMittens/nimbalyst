/**
 * The Agent Harness panel: the one screen that the extension bar button opens.
 *
 * The panel has a file list on the left and two tabs on the right. The list shows the
 * `.harness` files of the workspace and a "New harness" action. A picked file shows the
 * "Rules" tab, which is the same canvas, rule side panel, banner and error view as the
 * editor tab (`HarnessView`), and the "Dry run" tab (`DryRunPanel`, set to the picked
 * file). The Rules tab reads and writes the file through the file service of the host
 * (`useDiskFile`), with absolute paths built from `host.workspacePath`.
 *
 * "New harness" asks for a file name, lets the user pick a template (`TemplatePicker`)
 * and writes the new file into the workspace root. It never overwrites a file.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { JSX } from 'react';
import { join } from 'pathe';
import type { PanelHost } from '@nimbalyst/extension-sdk';
import { HarnessView } from '../HarnessView';
import { TemplatePicker } from '../TemplatePicker';
import { DryRunPanel } from './DryRunPanel';
import { getFileService } from './fileService';
import type { HarnessFileService } from './fileService';
import { findHarnessFiles, harnessFilePath } from './harnessFiles';
import type { HarnessFileRef } from './harnessFiles';
import { useDiskFile } from './useDiskFile';

/** The two tabs of a picked file. */
type Tab = 'rules' | 'dry-run';

/** A new file name: letters and numbers first, then letters, numbers, dots, dashes and underscores. */
const NEW_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The ending of every harness file name. */
const EXTENSION = '.harness';

/** The text shown when a name has characters that the list cannot show. */
const BAD_NAME = 'Use only letters, numbers, dots, dashes and underscores in the file name.';

/** The props of the panel. */
export interface HarnessPanelProps {
  /** The panel host from Nimbalyst. */
  host: PanelHost;
  /**
   * The file calls to use. Left out, the panel uses the service that `activate` stored.
   * A test passes a fake here.
   */
  files?: HarnessFileService;
}

/**
 * Turns the name that the user typed into a file name that ends in `.harness`.
 *
 * Args:
 *     typed::string
 *         What the user typed, with or without the `.harness` ending.
 *
 * Returns:
 *     string | null
 *         The file name, or null when the name is empty or has a character that is not
 *         allowed (a slash, a space or a leading dot).
 */
function fileNameOf(typed: string): string | null {
  const trimmed = typed.trim();
  const stem = trimmed.endsWith(EXTENSION) ? trimmed.slice(0, -EXTENSION.length) : trimmed;
  return NEW_NAME.test(stem) ? `${stem}${EXTENSION}` : null;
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
 * Tells whether two list entries are the same file.
 *
 * Args:
 *     a::HarnessFileRef | null
 *         The first entry.
 *     b::HarnessFileRef | null
 *         The second entry.
 *
 * Returns:
 *     boolean
 *         True when both exist and have the same folder kind, folder and name.
 */
function sameFile(a: HarnessFileRef | null, b: HarnessFileRef | null): boolean {
  return a !== null && b !== null && a.folder === b.folder && a.dir === b.dir && a.name === b.name;
}

/**
 * The panel with its file service resolved. It shows an error line instead of the
 * panel when the extension has not stored a file service.
 *
 * Args:
 *     props::HarnessPanelProps
 *         The host, and optionally the file calls to use.
 *
 * Returns:
 *     JSX.Element
 *         The panel, with the class `harness-panel` on its root.
 */
export function HarnessPanel(props: HarnessPanelProps): JSX.Element {
  const { host, files } = props;
  const resolved = useMemo(() => {
    try {
      return { service: files ?? getFileService(), error: null as string | null };
    } catch (failure) {
      return { service: null, error: errorText(failure) };
    }
  }, [files]);
  if (resolved.service === null) {
    return (
      <div className="harness-panel harness-panel-unready select-text" role="alert" style={{ padding: 16, color: 'var(--nim-error)' }}>
        {resolved.error}
      </div>
    );
  }
  return <HarnessPanelBody host={host} files={resolved.service} />;
}

/**
 * The body of the panel, once the file calls are known.
 *
 * Args:
 *     props::{ host: PanelHost; files: HarnessFileService }
 *         The host and the file calls.
 *
 * Returns:
 *     JSX.Element
 *         The file list on the left and the tabs or the New harness steps on the right.
 */
function HarnessPanelBody(props: { host: PanelHost; files: HarnessFileService }): JSX.Element {
  const { host, files } = props;
  const [list, setList] = useState<HarnessFileRef[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [skipped, setSkipped] = useState<string | null>(null);
  const [picked, setPicked] = useState<HarnessFileRef | null>(null);
  const [tab, setTab] = useState<Tab>('rules');
  // The New harness steps: null when the user is not making a file.
  const [step, setStep] = useState<'name' | 'template' | null>(null);
  const [typedName, setTypedName] = useState('');
  const [newName, setNewName] = useState<string | null>(null);
  const [newError, setNewError] = useState<string | null>(null);

  const path = picked === null ? null : harnessFilePath(host.workspacePath, picked);
  const disk = useDiskFile(files, path);

  /**
   * Reads the list of harness files from the host and shows it.
   *
   * Returns:
   *     Promise<void>
   *         A promise that ends when the list is on screen. A failure goes into the error line.
   */
  const refresh = useCallback(async (): Promise<void> => {
    try {
      const found = await findHarnessFiles(host);
      setList(found.files);
      setSkipped(found.skipped);
      setListError(null);
    } catch (failure) {
      setList([]);
      setListError(`Could not list the harness files: ${errorText(failure)}`);
    }
  }, [host]);

  // Find the harness files once, when the panel opens.
  useEffect(() => {
    void refresh();
  }, [refresh]);

  /**
   * Handles a click on a file in the list. A new file opens on the Rules tab and leaves
   * the New harness steps. A click on the file that is already picked reads it again.
   *
   * Args:
   *     ref::HarnessFileRef
   *         The file that the user clicked.
   */
  function pick(ref: HarnessFileRef): void {
    setStep(null);
    setNewError(null);
    if (sameFile(picked, ref)) {
      disk.reload();
      return;
    }
    setPicked(ref);
    setTab('rules');
  }

  /** Opens the first step of New harness: the name field. */
  function startNew(): void {
    setStep('name');
    setTypedName('');
    setNewName(null);
    setNewError(null);
  }

  /** Leaves the New harness steps and goes back to the picked file. */
  function cancelNew(): void {
    setStep(null);
    setNewError(null);
  }

  /**
   * Checks the typed name and goes to the template step. The name must be plain, it must
   * not be in the list and it must not exist on disk. The list check runs at once. The
   * disk check follows, because a file can exist without being in the list.
   */
  async function continueWithName(): Promise<void> {
    const name = fileNameOf(typedName);
    if (name === null) {
      setNewError(BAD_NAME);
      return;
    }
    const known = (list ?? []).some((ref) => ref.name.toLowerCase() === name.toLowerCase() && ref.folder === 'workspace');
    if (known) {
      setNewError(`A file named ${name} already exists. Pick another name.`);
      return;
    }
    setNewError(null);
    try {
      if (await files.fileExists(join(host.workspacePath, name))) {
        setNewError(`A file named ${name} already exists. Pick another name.`);
        return;
      }
    } catch (failure) {
      setNewError(`Could not check the file name: ${errorText(failure)}`);
      return;
    }
    setNewName(name);
    setStep('template');
  }

  /**
   * Writes the new file with the template that the user picked, then opens it. The call
   * checks again that the name is free right before the write, so a file that appeared
   * after the name step is never overwritten.
   *
   * Args:
   *     templateText::string
   *         The full text of the template.
   */
  async function createWith(templateText: string): Promise<void> {
    if (newName === null) return;
    const target = join(host.workspacePath, newName);
    try {
      if (await files.fileExists(target)) {
        setNewError(`A file named ${newName} already exists. Pick another name.`);
        return;
      }
      await files.writeFile(target, templateText);
    } catch (failure) {
      setNewError(`Could not create the file: ${errorText(failure)}`);
      return;
    }
    await refresh();
    setPicked({ folder: 'workspace', dir: '.', name: newName });
    setTab('rules');
    setStep(null);
    setNewError(null);
  }

  let main: JSX.Element;
  if (step === 'name') {
    main = (
      <form
        className="harness-panel-new select-text"
        style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 16, maxWidth: 480 }}
        onSubmit={(event) => {
          event.preventDefault();
          void continueWithName();
        }}
      >
        <h3 className="harness-panel-new-title" style={{ margin: 0 }}>
          New harness
        </h3>
        <label>
          File name{' '}
          <input
            aria-label="File name"
            value={typedName}
            placeholder="team"
            onChange={(event) => setTypedName(event.target.value)}
          />
        </label>
        <div className="harness-panel-new-hint" style={{ color: 'var(--nim-text-muted)' }}>
          The file goes into the workspace folder and ends in .harness.
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="submit" className="harness-panel-new-continue">
            Continue
          </button>
          <button type="button" className="harness-panel-new-cancel" onClick={cancelNew}>
            Cancel
          </button>
        </div>
        {newError !== null && (
          <div className="harness-panel-new-error" role="alert" style={{ color: 'var(--nim-error)' }}>
            {newError}
          </div>
        )}
      </form>
    );
  } else if (step === 'template') {
    main = (
      <div className="harness-panel-new-template" style={{ display: 'flex', flexDirection: 'column' }}>
        <TemplatePicker readOnly={false} onPick={(templateText) => void createWith(templateText)} />
        <div style={{ padding: '0 16px' }}>
          <button type="button" className="harness-panel-new-cancel" onClick={cancelNew}>
            Cancel
          </button>
        </div>
        {newError !== null && (
          <div className="harness-panel-new-error select-text" role="alert" style={{ padding: 16, color: 'var(--nim-error)' }}>
            {newError}
          </div>
        )}
      </div>
    );
  } else if (picked === null) {
    main = (
      <div className="harness-panel-no-pick select-text" style={{ padding: 16, color: 'var(--nim-text-muted)' }}>
        Pick a harness file on the left, or click New harness.
      </div>
    );
  } else {
    main = (
      <div className="harness-panel-file-view" style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
        <div
          className="harness-panel-tabs"
          role="tablist"
          style={{ display: 'flex', gap: 4, alignItems: 'center', padding: '4px 8px', borderBottom: '1px solid var(--nim-border)' }}
        >
          {(['rules', 'dry-run'] as const).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              className="harness-panel-tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              style={{
                padding: '4px 10px',
                color: 'var(--nim-text)',
                background: tab === id ? 'var(--nim-bg-tertiary)' : 'transparent',
                border: '1px solid var(--nim-border)',
                borderRadius: 4,
              }}
            >
              {id === 'rules' ? 'Rules' : 'Dry run'}
            </button>
          ))}
          {tab === 'rules' && (
            <button
              type="button"
              className="harness-panel-open-as-tab"
              onClick={() => host.openFile(harnessFilePath(host.workspacePath, picked))}
              style={{ marginLeft: 'auto', color: 'var(--nim-primary)', background: 'transparent', border: 'none', cursor: 'pointer' }}
            >
              Open as tab
            </button>
          )}
        </div>
        {tab === 'rules' ? (
          <div className="harness-panel-rules" style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
            {disk.notice !== null && (
              <div
                className="harness-panel-notice select-text"
                role="status"
                style={{ padding: '6px 12px', color: 'var(--nim-warning)', background: 'var(--nim-bg-secondary)' }}
              >
                {disk.notice}
              </div>
            )}
            <HarnessView
              text={disk.text}
              readOnly={false}
              isLoading={disk.isLoading}
              loadError={disk.loadError}
              saveError={disk.saveError}
              onChange={disk.edit}
            />
          </div>
        ) : (
          <div className="harness-panel-dry-run" style={{ flex: 1, minHeight: 0 }}>
            <DryRunPanel host={host} presetFile={picked} />
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className="harness-panel"
      style={{ display: 'flex', width: '100%', height: '100%', color: 'var(--nim-text)', background: 'var(--nim-bg)' }}
    >
      <nav
        className="harness-panel-list select-text"
        aria-label="Harness files"
        style={{ width: 220, display: 'flex', flexDirection: 'column', gap: 4, padding: 8, overflowY: 'auto', borderRight: '1px solid var(--nim-border)' }}
      >
        <button type="button" className="harness-panel-new-button" onClick={startNew}>
          New harness
        </button>
        {list === null && (
          <div className="harness-panel-list-loading" style={{ color: 'var(--nim-text-muted)' }}>
            Looking for harness files...
          </div>
        )}
        {listError !== null && (
          <div className="harness-panel-list-error" role="alert" style={{ color: 'var(--nim-error)' }}>
            {listError}
          </div>
        )}
        {list !== null && list.length === 0 && (
          <div className="harness-panel-empty" style={{ color: 'var(--nim-text-muted)' }}>
            No harness files in this workspace yet. Click New harness to start from a template.
          </div>
        )}
        {skipped !== null && (
          <div className="harness-panel-skipped" style={{ color: 'var(--nim-text-muted)' }}>
            {skipped}
          </div>
        )}
        {(list ?? []).map((ref) => (
          <button
            key={`${ref.folder}:${ref.dir}:${ref.name}`}
            type="button"
            className="harness-panel-file"
            aria-current={step === null && sameFile(picked, ref) ? 'true' : undefined}
            onClick={() => pick(ref)}
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'flex-start',
              padding: '4px 8px',
              textAlign: 'left',
              color: 'var(--nim-text)',
              background: step === null && sameFile(picked, ref) ? 'var(--nim-bg-tertiary)' : 'transparent',
              border: '1px solid var(--nim-border)',
              borderRadius: 4,
            }}
          >
            <span>{ref.name}</span>
            <span style={{ color: 'var(--nim-text-faint)' }}>{ref.folder}</span>
          </button>
        ))}
      </nav>
      <div className="harness-panel-main" style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0 }}>
        {main}
      </div>
    </div>
  );
}
