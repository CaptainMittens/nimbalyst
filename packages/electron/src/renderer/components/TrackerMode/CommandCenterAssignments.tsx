import React, { useState } from 'react';
import { RUN_SHEET_CHANNELS, type AssignStepRequest, type MoveStepResult } from '../../../shared/runSheet';
import { sessionKey, type BoardSession, type BoardTask } from './commandCenterSessions';

interface Props {
  row: BoardSession;
  task: BoardTask;
  records: Map<string, BoardSession>;
  select: (key: string, taskKey?: string) => void;
  refresh: () => void;
}

export function CommandCenterAssignments({ row, task, records, select, refresh }: Props) {
  const [draft, setDraft] = useState<{ expected: string; ids: string[] }>();
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const assigned = task.assignments.map((a) => a.id);
  const stale = draft && draft.expected !== task.expected;
  const project = row.project.path;
  const candidates = Array.from(records.values()).filter(
    (r) => r.project.path === project && !r.meta.remoteHostDeviceId,
  );
  const available = new Set(candidates.map((r) => r.meta.id));
  const unavailable = draft?.ids.some((id) => !available.has(id));
  const changed = draft && JSON.stringify(draft.ids) !== JSON.stringify(assigned);
  const confirm =
    draft &&
    changed &&
    !busy &&
    !stale &&
    !error &&
    !unavailable &&
    !task.assignmentLock &&
    draft.ids.length > 0 &&
    draft.ids.length <= 100;
  function reset() {
    setDraft(undefined);
    setQuery('');
    setError('');
  }
  async function save() {
    if (!draft || !confirm) return;
    setBusy(true);
    const request: AssignStepRequest = {
      workspacePath: project,
      coordinatorSessionId: task.coordinatorSessionId,
      stepId: task.step.id,
      expected: draft.expected,
      sessionIds: draft.ids,
    };
    try {
      const result: MoveStepResult = await window.electronAPI.invoke(RUN_SHEET_CHANNELS.assignStep, request);
      if (result.success) {
        reset();
        if (!draft.ids.includes(row.meta.id)) select(sessionKey(project, draft.ids[0]), task.key);
      } else setError(result.message);
    } catch {
      setError('Could not confirm the edit. Check the refreshed plan before trying again.');
    } finally {
      setBusy(false);
      refresh();
    }
  }

  return (
    <section className="cc-assignments" aria-label="Task assignments">
      <h3>Assigned sessions</h3>
      {!draft ? (
        <>
          {!assigned.length && <p>Unassigned</p>}
          {task.assignments.map(({ id, key, label }, i) => {
            const text = (i ? 'Collaborator' : 'Owner') + ' · ' + (label || 'Unavailable');
            return label && row.key !== key ? (
              <button key={id} onClick={() => select(key, task.key)}>
                {text}
              </button>
            ) : (
              <span key={id}>{text}</span>
            );
          })}
          {task.assignmentLock ? (
            <small>{task.assignmentLock}</small>
          ) : (
            <button onClick={() => setDraft({ expected: task.expected, ids: assigned })}>Edit assignments</button>
          )}
        </>
      ) : (
        <>
          <p>
            Choose local sessions in {row.project.name}. The owner receives blockers. Everyone shares one stage.
            Saving won’t start a session or send a prompt.
          </p>
          <input
            type="search"
            aria-label="Find a session"
            placeholder="Find a session"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <fieldset disabled={busy || !!stale || !!error}>
            {draft.ids
              .filter((id) => !available.has(id))
              .map((id, i) => (
                <label key={id}>
                  <input
                    type="checkbox"
                    checked
                    onChange={() => setDraft({ ...draft, ids: draft.ids.filter((item) => item !== id) })}
                  />
                  Unavailable session {i + 1}
                </label>
              ))}
            {candidates
              .filter(
                ({ meta }) =>
                  draft.ids.includes(meta.id) ||
                  [meta.title, meta.provider, meta.id]
                    .join(' ')
                    .toLowerCase()
                    .includes(query.trim().toLowerCase()),
              )
              .map(({ meta }) => {
                const checked = draft.ids.includes(meta.id);
                const owner = draft.ids[0] === meta.id;
                return (
                  <div key={meta.id}>
                    <label>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setDraft({
                            ...draft,
                            ids: checked ? draft.ids.filter((id) => id !== meta.id) : [...draft.ids, meta.id],
                          })
                        }
                      />
                      <span>
                        {meta.title}
                        <small>
                          {meta.provider} · {meta.id.slice(0, 8)}
                          {meta.workflowCoordinatorSessionId === task.coordinatorSessionId && ' · Workflow participant'}
                        </small>
                      </span>
                    </label>
                    {owner ? (
                      <strong>Owner</strong>
                    ) : (
                      checked && (
                        <button
                          onClick={() =>
                            setDraft({ ...draft, ids: [meta.id, ...draft.ids.filter((id) => id !== meta.id)] })
                          }
                          aria-label={'Make ' + meta.title + ' owner'}
                        >
                          Make owner
                        </button>
                      )
                    )}
                  </div>
                );
              })}
          </fieldset>
          {unavailable && <p className="cc-warning">Deselect unavailable sessions before saving.</p>}
          {draft.ids.length > 100 && <p className="cc-warning">Choose up to 100 sessions.</p>}
          <small>
            {draft.ids.length} selected ·{' '}
            {draft.ids.length
              ? 'Owner · ' + (records.get(sessionKey(project, draft.ids[0]))?.meta.title ?? 'Unavailable')
              : 'Choose an owner'}
          </small>
          {error || stale ? (
            <p role="alert">{error || 'The plan changed. Close and review the latest assignments.'}</p>
          ) : null}
          <div className="cc-line">
            <button disabled={busy} onClick={reset}>
              {stale || error ? 'Close editor' : 'Cancel'}
            </button>
            {!stale && !error && (
              <button className="cc-primary" disabled={!confirm} onClick={save}>
                {busy ? 'Saving…' : 'Confirm assignments'}
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
