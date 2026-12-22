import React, { useCallback, useEffect, useState } from 'react';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import type { SessionMeta } from '@nimbalyst/runtime/ai/adapters/sessionStore';
import { parseRunSheet } from '@nimbalyst/runtime/core/runSheet';
import DropDown, { DropDownItem } from '@nimbalyst/runtime/editor/ui/DropDown';
import { RUN_SHEET_CHANNELS, type MoveStepResult, type ProjectRunSheets } from '../../../shared/runSheet';
import { sessionWorkflowAtom } from '../../store/atoms/sessions';
import { sessionListChangeAtom } from '../../store/atoms/sessionListChange';
import { setViewModeAtom } from '../../store/atoms/agentMode';
import { workflowBuilderRequestAtom } from '../../store/atoms/commandCenterRequest';
import { setWindowModeAtom } from '../../store/atoms/windowMode';
import { InputMenuButtonContent, inputMenuButtonClass } from './InputMenuButtonContent';

interface Props {
  sessionId: string;
  workspacePath: string;
}

const itemStyle = 'block w-full text-left px-2 py-1 rounded hover:bg-nim-hover focus:bg-nim-hover truncate';

// DropDown mounts its children only while open. Avoid reading every project's
// sheets for each transcript kept mounted in the background.
function WorkflowOptions({
  workspacePath,
  selected,
  choose,
  start,
  onSelectedTitle,
}: {
  workspacePath: string;
  selected?: string;
  choose: (id: string | null, title?: string) => void;
  start: (file: string) => void;
  onSelectedTitle: (title: string) => void;
}) {
  const store = useStore();
  const [choices, setChoices] = useState<{ id: string; title: string; owner: string }[]>([]);
  const [drafts, setDrafts] = useState<{ file: string; title: string }[]>([]);
  const [notice, setNotice] = useState('Loading workflows…');
  const requestBuilder = useSetAtom(workflowBuilderRequestAtom);
  const setWindowMode = useSetAtom(setWindowModeAtom);
  const setViewMode = useSetAtom(setViewModeAtom);

  function createWorkflow() {
    requestBuilder(workspacePath);
    setWindowMode('agent');
    setViewMode('command-center');
  }

  useEffect(() => {
    let disposed = false;
    async function load() {
      const result = await window.electronAPI.invoke('sessions:list', workspacePath, {
        includeArchived: false,
        includeUncommittedCounts: false,
        includeRunSheets: true,
      });
      if (disposed) return;
      if (!result?.success || !result.runSheets) throw new Error('No workflow data');
      const local = new Map(
        (result.sessions as SessionMeta[])
          .filter(
            (s) =>
              s.workspaceId === workspacePath &&
              !s.isArchived &&
              !s.remoteHostDeviceId &&
              s.sessionType !== 'workstream'
          )
          .map((s) => [s.id, s])
      );
      const { sheets, incomplete, drafts: saved = [] } = result.runSheets as ProjectRunSheets;
      setDrafts(
        saved
          .map(({ file, markdown }) => ({ file, title: parseRunSheet(markdown).title || file }))
          .sort((a, b) => a.title.localeCompare(b.title))
      );
      const options = sheets
        .flatMap(({ coordinatorSessionId: id, markdown }) => {
          const owner = local.get(id);
          if (!owner) return [];
          const doc = parseRunSheet(markdown);
          return doc.isRunSheet ? [{ id, title: doc.title || owner.title || id, owner: owner.title }] : [];
        })
        .sort((a, b) => a.title.localeCompare(b.title));
      setChoices(options);
      const joined = selected && options.find(item => item.id === selected);
      if (joined) onSelectedTitle(joined.title);
      setNotice(
        incomplete
          ? 'Some workflows could not be read.'
          : selected && !joined
          ? 'The joined workflow is unavailable.'
          : options.length || saved.length
          ? ''
          : 'No saved workflows in this project.'
      );
    }
    // Keep a single read in flight. A change during that read queues one more.
    let reading = false;
    let pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      timer = undefined;
      if (disposed || document.hidden) return;
      pending = false;
      reading = true;
      try {
        await load();
      } catch {
        if (!disposed) setNotice('Could not refresh workflows. Reopen to try again.');
      } finally {
        reading = false;
        if (pending) schedule();
      }
    }
    function schedule() {
      if (disposed || document.hidden || timer !== undefined) return;
      if (reading) pending = true;
      else timer = setTimeout(refresh, 250);
    }
    const unsubscribe = store.sub(sessionListChangeAtom, () => {
      const change = store.get(sessionListChangeAtom);
      // Session-only hints carry no path. Only query the picker's own project.
      if (change && (!change.workspacePath || change.workspacePath === workspacePath)) schedule();
    });
    window.addEventListener('focus', schedule);
    document.addEventListener('visibilitychange', schedule);
    const reconcile = setInterval(schedule, 30_000);
    void refresh();
    return () => {
      disposed = true;
      unsubscribe();
      window.removeEventListener('focus', schedule);
      document.removeEventListener('visibilitychange', schedule);
      clearTimeout(timer);
      clearInterval(reconcile);
    };
  }, [workspacePath, selected, store, onSelectedTitle]);

  return (
    <>
      <DropDownItem className={itemStyle} onClick={createWorkflow}>
        <span className="flex items-center gap-1.5">
          <span aria-hidden="true" className="flex"><MaterialSymbol icon="add" size={16} /></span>
          Create workflow…
        </span>
      </DropDownItem>
      <hr className="my-1 border-nim" />
      <DropDownItem className={itemStyle} onClick={() => choose(null)}>
        {selected ? 'Leave workflow' : 'No workflow'}
      </DropDownItem>
      {choices.map(({ id, title, owner }) => (
        <DropDownItem
          key={id}
          className={itemStyle}
          title={title + ' · ' + owner + ' · ' + id}
          onClick={() => choose(id, title)}
        >
          {selected === id && '✓ '}
          {title}
          <span className="ml-2 text-nim-muted">
            {owner} · {id.slice(0, 8)}
          </span>
        </DropDownItem>
      ))}
      {drafts.map(({ file, title }) => (
        <DropDownItem
          key={file}
          className={itemStyle}
          title={title + ' · ' + file + ' · starts a copy in this chat'}
          onClick={() => start(file)}
        >
          {title}
          <span className="ml-2 text-nim-muted">Saved workflow</span>
        </DropDownItem>
      ))}
      {notice && (
        <p role="status" className="px-2 py-1 text-nim-muted">
          {notice}
        </p>
      )}
    </>
  );
}

export function SessionWorkflowPicker({ sessionId, workspacePath }: Props) {
  const membership = useAtomValue(sessionWorkflowAtom(sessionId));
  // A rename changes the sheet, not the session's saved membership.
  const [resolved, setResolved] = useState<{
    sessionId: string;
    workspacePath: string;
    membership: typeof membership;
    title: string;
  }>();
  const rememberTitle = useCallback((title: string) => {
    setResolved({ sessionId, workspacePath, membership, title });
  }, [sessionId, workspacePath, membership]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function choose(coordinatorSessionId: string | null, title?: string) {
    setError('');
    if (
      saving ||
      (coordinatorSessionId === (membership?.coordinatorSessionId ?? null) && title === membership?.title)
    )
      return;
    await send(RUN_SHEET_CHANNELS.setMembership, { workspacePath, sessionId, coordinatorSessionId });
  }

  async function send(channel: string, request: object) {
    setError('');
    setSaving(true);
    try {
      const result: MoveStepResult = await window.electronAPI.invoke(channel, request);
      if (!result.success) setError(result.message);
    } catch {
      setError('Could not save the workflow. Reopen the menu to try again.');
    } finally {
      setSaving(false);
    }
  }

  const currentTitle = resolved?.sessionId === sessionId && resolved.workspacePath === workspacePath &&
    resolved.membership === membership ? resolved.title : membership?.title;
  const label = saving ? 'Saving…' : currentTitle ?? 'Join workflow';
  return (
    <div className="session-workflow-picker flex min-w-0 max-w-full flex-wrap items-center gap-2">
      <DropDown
        disabled={saving}
        buttonAriaLabel={'Session workflow, ' + label}
        buttonContent={<InputMenuButtonContent icon="account_tree" label={membership ? 'Workflow · ' + label : label} />}
        buttonClassName={`session-workflow-button ${inputMenuButtonClass} max-w-[min(200px,100%)]`}
        className="session-workflow-menu z-[1000] max-h-[min(50vh,320px)] w-80 max-w-[90vw] overflow-y-auto rounded-lg border border-nim bg-nim-secondary p-1 text-xs text-nim shadow-lg"
      >
        <WorkflowOptions
          workspacePath={workspacePath}
          selected={membership?.coordinatorSessionId}
          choose={choose}
          start={(file) => send(RUN_SHEET_CHANNELS.startDraft, { workspacePath, sessionId, file })}
          onSelectedTitle={rememberTitle}
        />
      </DropDown>
      {error && (
        <span role="alert" className="select-text text-xs text-nim-error">
          {error}
        </span>
      )}
    </div>
  );
}
