import React, { useEffect, useState } from 'react';
import { UnifiedDiffView } from '@nimbalyst/runtime/ui/git/UnifiedDiffView';
import type { RunSheetShipRepo } from '@nimbalyst/runtime/core/runSheetTypes';
import { getRelativeWorkspacePath } from '../../../shared/pathUtils';
import { isCheckLogPath, RUN_SHEET_CHANNELS, type CheckLog } from '../../../shared/runSheet';
import { loadSessionFiles } from '../../services/sessionFilesLoader';
import type { BoardSession } from './commandCenterSessions';

interface Diff {
  unifiedDiff: string;
  isBinary: boolean;
  source: 'session-history' | 'session-history-disk-fallback' | 'none';
}

function FileDiff({ row, file }: { row: BoardSession; file: string }) {
  const [diff, setDiff] = useState<Diff | null>();
  useEffect(() => {
    let active = true;
    void window.electronAPI.invoke('session:file-diff', row.project.path, row.meta.id, file).then(
      (value: Diff) => {
        if (active) setDiff(value?.source ? value : null);
      },
      () => {
        if (active) setDiff(null);
      },
    );
    return () => {
      active = false;
    };
  }, [row.project.path, row.meta.id, file]);
  if (diff === undefined) return <p role="status">Loading changes…</p>;
  if (!diff || diff.source === 'none') return <p role="status">No session snapshot available for this file.</p>;
  return (
    <div className="cc-file-diff">
      <p>
        {diff.source === 'session-history-disk-fallback'
          ? 'Compared with the current file on disk. Other edits may be included.'
          : 'Compared recorded session snapshots.'}
      </p>
      <div tabIndex={0} className="cc-proof">
        <UnifiedDiffView diff={diff.unifiedDiff} isBinary={diff.isBinary} />
      </div>
    </div>
  );
}

function ChangedFiles({ row }: { row: BoardSession }) {
  const [files, setFiles] = useState<string[] | null>();
  const [selected, setSelected] = useState<string>();
  const { id } = row.meta;
  const { path } = row.project;
  useEffect(() => {
    let active = true;
    void loadSessionFiles(id, 'edited').then(
      (links) => {
        if (!active) return;
        const paths = links
          .filter(
            (link) =>
              link.sessionId === id && link.workspaceId === path && link.linkType === 'edited' && link.filePath,
          )
          .map((link) => link.filePath);
        setFiles([...new Set(paths)].sort());
      },
      () => {
        if (active) setFiles(null);
      },
    );
    return () => {
      active = false;
    };
  }, [id, path]);
  if (!files)
    return files === null ? (
      <p role="alert">Could not load edits. Reopen to retry.</p>
    ) : (
      <p role="status">Loading edits…</p>
    );
  if (!files.length) return <p>No edits recorded for this session.</p>;
  return (
    <div className="cc-edits">
      {files.map((file) => (
        <div key={file}>
          <button
            aria-expanded={file === selected}
            onClick={() => setSelected(selected === file ? undefined : file)}
          >
            View diff · {getRelativeWorkspacePath(file, path) ?? file}
          </button>
          {selected === file && <FileDiff row={row} file={file} />}
        </div>
      ))}
    </div>
  );
}

export function SessionChanges({ row }: { row: BoardSession }) {
  const [open, setOpen] = useState(false);
  if (row.meta.remoteHostDeviceId) return null;
  return (
    <section className="cc-changes">
      <button aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Hide changes' : 'View changes'}
      </button>
      {open && <ChangedFiles row={row} />}
    </section>
  );
}

function RecordedLog({ row, log }: { row: BoardSession; log: string }) {
  const [result, setResult] = useState<CheckLog | null>();
  const [loading, setLoading] = useState(false);
  if (!isCheckLogPath(log)) return <pre className="cc-proof">{log}</pre>;
  async function open() {
    setLoading(true);
    try {
      const value: CheckLog | null = await window.electronAPI.invoke(RUN_SHEET_CHANNELS.checkLog, {
        workspacePath: row.project.path,
        sessionId: row.meta.id,
        log,
      });
      setResult(typeof value?.text === 'string' ? value : null);
    } catch {
      setResult(null);
    } finally {
      setLoading(false);
    }
  }
  return (
    <div className="cc-log">
      <button disabled={loading} onClick={open}>
        {loading ? 'Loading…' : result ? 'Reload log' : 'Open log'} · {log}
      </button>
      {result === null && (
        <p role="alert">Log unavailable. Check that the text file still exists inside this checkout.</p>
      )}
      {result && (
        <>
          <pre className="cc-proof" tabIndex={0}>
            {result.text || 'Empty log'}
          </pre>
          {result.truncated && <small>Showing the first 256 KiB.</small>}
        </>
      )}
    </div>
  );
}

export function CheckEvidence({ row, repo }: { row: BoardSession; repo: RunSheetShipRepo }) {
  const { gate } = repo;
  if (!gate) return null;
  const failed = gate.result === 'red';
  const listed =
    failed &&
    row.issues.some((issue) =>
      issue.endsWith('Failed check · ' + repo.repo + ' · ' + (gate.summary || 'See the run sheet')),
    );
  const status = failed ? 'Failed check' : gate.result === 'green' ? 'Passed' : gate.result;
  return (
    <details className="cc-check">
      <summary>
        View check · {repo.repo}
        {gate.step && ' · Step ' + gate.step}
        {!listed && (
          <span className={failed ? 'cc-warning' : undefined}>
            {status}
            {gate.summary && ' · ' + gate.summary}
          </span>
        )}
      </summary>
      {gate.at && <small>{gate.at}</small>}
      {repo.commit && repo.commit !== 'none' && (
        <p>
          Commit · <code>{repo.commit}</code>
        </p>
      )}
      {gate.log ? <RecordedLog row={row} log={gate.log} /> : <small>No log recorded.</small>}
    </details>
  );
}
