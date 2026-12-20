import React, { useMemo, useRef, useState } from 'react';
import { useSetAtom } from 'jotai';
import { handoffRevisionAtom } from './useRestoreHandoffs';
import {
  HANDOFF_CHANNEL,
  AUTOMATION_CHANNEL,
  acceptedContext,
  HANDOFF_LIMIT,
  handoffContext,
  handoffPrompt,
  type HandoffRequest,
  type WorkflowStep,
  type HandoffSession,
  type HandoffResult,
} from '../../../shared/commandCenterHandoff';
import { sessionKey, type BoardSession, type BoardTask } from './commandCenterSessions';

interface Followup {
  stepId: string;
  target?: HandoffSession;
  mode: HandoffRequest['mode'];
  automatic: boolean;
  note: string;
}

interface Props {
  row: BoardSession;
  task?: BoardTask;
  records: Map<string, BoardSession>;
  select: (key: string) => void;
  refresh: () => void;
}

export function identity({ meta }: BoardSession): HandoffSession {
  return { id: meta.id, title: meta.title, provider: meta.provider, worktreeId: meta.worktreeId ?? null };
}
export function matches(person: HandoffSession, row?: BoardSession) {
  return (
    !!row &&
    !row.meta.remoteHostDeviceId &&
    person.id === row.meta.id &&
    person.provider === row.meta.provider &&
    person.title === row.meta.title &&
    person.worktreeId === (row.meta.worktreeId ?? null)
  );
}

export function CommandCenterHandoff({ row, task, records, select, refresh }: Props) {
  const [draft, setDraft] = useState<{ source: HandoffSession; target?: HandoffSession; markdown?: string }>();
  const [note, setNote] = useState('');
  const invalidate = useSetAtom(handoffRevisionAtom);
  const [mode, setMode] = useState<HandoffRequest['mode']>('review');
  const [evidence, setEvidence] = useState(false);
  const [timing, setTiming] = useState('now');
  const [persist, setPersist] = useState(false);
  const [followups, setFollowups] = useState<Followup[]>([]);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [result, setResult] = useState<HandoffResult>();
  const { path } = row.project;
  const stepId = task?.step.id;
  const coordinatorSessionId = task?.coordinatorSessionId;
  const sourceId = row.meta.id;
  const context = useMemo(
    () =>
      draft?.markdown && stepId && coordinatorSessionId
        ? handoffContext(draft.markdown, { coordinatorSessionId, stepId }, sourceId)
        : null,
    [draft?.markdown, stepId, coordinatorSessionId, sourceId],
  );
  if (!draft)
    return (
      <button
        className="cc-handoff-start"
        onClick={() => setDraft({ source: identity(row), markdown: task?.expected })}
      >
        Hand off
      </button>
    );

  const choices = Array.from(records.values()).filter(
    (other) => other.project.path === path && other.key !== row.key && !other.meta.remoteHostDeviceId,
  );
  const target = draft.target;
  const destination = target && records.get(sessionKey(path, target.id));
  const targetChanged = target && !matches(target, destination);
  const stale = !matches(draft.source, row) || draft.markdown !== task?.expected;
  const scheduled = timing !== 'now';
  const automatic = timing === 'automatic';
  const persistent = scheduled && persist;
  const local = [row, ...choices];
  const used = new Set([stepId]);
  function available(source?: HandoffSession) {
    const participant = local.find((r) => r.meta.id === source?.id);
    return (
      participant?.tasks.filter(
        (t) =>
          t.coordinatorSessionId === coordinatorSessionId &&
          t.expected === draft?.markdown &&
          !used.has(t.step.id) &&
          !t.accepted &&
          !t.issues.length &&
          t.assignments.some((a) => a.id === source?.id),
      ) ?? []
    );
  }
  const next: WorkflowStep[] = [];
  const editors =
    persistent &&
    followups.map((part, i) => {
      const source = i === 0 ? target : followups[i - 1].target;
      const tasks = available(source);
      used.add(part.stepId);
      const ref = { stepId: part.stepId, coordinatorSessionId: coordinatorSessionId ?? '' };
      const trigger =
        source && draft.markdown && tasks.some((t) => t.step.id === part.stepId)
          ? handoffContext(draft.markdown, ref, source.id)?.trigger
          : null;
      const destinations = local.filter((r) => r.meta.id !== source?.id);
      const receiver = part.target;
      const changed =
        receiver &&
        !matches(
          receiver,
          destinations.find((r) => r.meta.id === receiver.id),
        );
      const update = (patch: Partial<Followup>) =>
        setFollowups(followups.map((s, n) => (n === i ? { ...s, ...patch } : s)));
      let message = '';
      if (source && trigger?.canArm && receiver && !changed) {
        const details = {
          source,
          target: receiver,
          task: ref,
          workspacePath: path,
          note: part.note,
          mode: part.mode,
          includeEvidence: false,
        };
        message = handoffPrompt(details, acceptedContext(trigger.identity));
        if (message.length <= HANDOFF_LIMIT)
          next.push({ automatic: part.automatic, request: { ...details, preview: message } });
      }
      return (
        <fieldset className="cc-followup" disabled={busy} key={i}>
          <legend>
            Handoff {i + 2} · From {source?.title}
          </legend>
          <label>
            After acceptance of
            <select value={part.stepId} onChange={(e) => update({ stepId: e.target.value })}>
              <option value="">Select an assigned task</option>
              {tasks.map((t) => (
                <option key={t.key} value={t.step.id}>
                  {t.title} · {t.step.id}
                </option>
              ))}
            </select>
          </label>
          <label>
            Send to
            <select
              disabled={i < followups.length - 1}
              value={changed ? '' : receiver?.id ?? ''}
              onChange={(e) => {
                const r = destinations.find((r) => r.meta.id === e.target.value);
                update({ target: r && identity(r) });
              }}
            >
              <option value="">Choose a session</option>
              {destinations.map((r) => (
                <option key={r.key} value={r.meta.id}>
                  {r.meta.title} · {r.meta.provider} · {r.meta.id.slice(0, 8)}
                </option>
              ))}
            </select>
          </label>
          {changed && <small role="alert">Session changed. Remove later steps and choose again.</small>}
          <label>
            Purpose
            <select
              value={part.mode}
              onChange={(e) => update({ mode: e.target.value === 'continue' ? 'continue' : 'review' })}
            >
              <option value="review">Review</option>
              <option value="continue">Continue</option>
            </select>
          </label>
          <label>
            Approval
            <select
              value={part.automatic ? 'automatic' : 'ask'}
              onChange={(e) => update({ automatic: e.target.value === 'automatic' })}
            >
              <option value="ask">Ask me first</option>
              <option value="automatic">Send automatically</option>
            </select>
          </label>
          <label>
            Instructions
            <textarea
              rows={2}
              value={part.note}
              maxLength={HANDOFF_LIMIT}
              onChange={(e) => update({ note: e.target.value })}
            />
          </label>
          {message && <pre aria-label={'Handoff ' + (i + 2) + ' preview'}>{message}</pre>}
          {message.length > HANDOFF_LIMIT && <small role="alert">Shorten these instructions.</small>}
          {i === followups.length - 1 && (
            <button onClick={() => setFollowups(followups.slice(0, -1))}>Remove last handoff</button>
          )}
        </fieldset>
      );
    });
  const last = followups.length ? followups[followups.length - 1].target : target;
  const preview = handoffPrompt(
    { source: draft.source, mode, note, includeEvidence: evidence },
    scheduled && context?.trigger ? acceptedContext(context.trigger.identity) : context,
  );
  const valid =
    target &&
    !targetChanged &&
    !stale &&
    (task ? !!context : !!note.trim()) &&
    preview.length <= HANDOFF_LIMIT &&
    (!persistent || next.length === followups.length) &&
    (!scheduled || context?.trigger?.canArm);
  function reset() {
    setFollowups([]);
    setPersist(false);
    setDraft(undefined);
    setResult(undefined);
    setEvidence(false);
    setTiming('now');
    setNote('');
    setMode('review');
  }
  async function queue() {
    if (!valid || !draft || !target || pending.current || result?.success) return;
    pending.current = true;
    setBusy(true);
    setResult(undefined);
    const request: HandoffRequest = {
      workspacePath: path,
      source: draft.source,
      target,
      note,
      mode,
      includeEvidence: evidence,
      preview,
      ...(task ? { task: { stepId: task.step.id, coordinatorSessionId: task.coordinatorSessionId } } : {}),
    };
    try {
      const response: HandoffResult = scheduled
        ? await window.electronAPI.invoke(AUTOMATION_CHANNEL, {
            action: 'arm',
            request,
            automatic,
            ...(persistent ? { persistent, next } : {}),
          })
        : await window.electronAPI.invoke(HANDOFF_CHANNEL, request);
      if (!response?.message) throw new Error('Missing handoff receipt');
      if (!response.cancelled) setResult(response);
    } catch {
      setResult({
        success: false,
        message: scheduled
          ? 'Check Scheduled handoffs before trying again.'
          : 'Delivery is uncertain. Check the receiving session before retrying.',
      });
    } finally {
      if (scheduled) invalidate((n) => n + 1);
      setBusy(false);
      pending.current = false;
      refresh();
    }
  }
  return (
    <section className="cc-handoff" aria-label="Session handoff">
      <h3>{task ? 'Task handoff · ' + task.title : 'Session handoff'}</h3>
      {result && <p role={result.success ? 'status' : 'alert'}>{result.message}</p>}
      {result?.success ? (
        <div className="cc-line">
          {destination && !targetChanged && (
            <button onClick={() => select(destination.key)}>View receiving session</button>
          )}
          <button onClick={reset}>Done</button>
        </div>
      ) : (
        <>
          {!choices.length ? (
            <p>No other local sessions in {row.project.name}.</p>
          ) : (
            <>
              <label>
                Destination session
                <select
                  disabled={busy || (persistent && followups.length > 0)}
                  value={targetChanged ? '' : target?.id ?? ''}
                  onChange={(event) => {
                    const other = choices.find((candidate) => candidate.meta.id === event.target.value);
                    setDraft({ ...draft, target: other && identity(other) });
                    setResult(undefined);
                  }}
                >
                  <option value="">Choose a session in {row.project.name}</option>
                  {choices.map(({ meta }) => (
                    <option key={meta.id} value={meta.id}>
                      {meta.title} · {meta.provider} · {meta.id.slice(0, 8)}
                      {task?.assignments.some((a) => a.id === meta.id) ? ' · Assigned' : ''}
                    </option>
                  ))}
                </select>
              </label>
              {targetChanged ? (
                <p role="alert">The destination changed. Choose a session again.</p>
              ) : (
                destination && (
                  <>
                    <small>
                      {destination.activity} ·{' '}
                      {destination.meta.controls?.queuePaused
                        ? 'Queue paused. This handoff will wait.'
                        : 'The session may start immediately and use its own tools.'}
                    </small>
                    {draft.source.worktreeId !== target?.worktreeId && (
                      <small className="cc-warning">Different checkouts. Files will not be copied.</small>
                    )}
                  </>
                )
              )}
              <label>
                Handoff purpose
                <select
                  disabled={busy}
                  value={mode}
                  onChange={(e) => setMode(e.target.value === 'continue' ? 'continue' : 'review')}
                >
                  <option value="review">Review · request findings</option>
                  <option value="continue">Continue · pick up the work</option>
                </select>
              </label>
              {task && (
                <label>
                  When to send
                  <select
                    value={timing}
                    disabled={busy}
                    onChange={(e) => {
                      setTiming(e.target.value);
                      setEvidence(false);
                      setResult(undefined);
                    }}
                  >
                    <option value="now">Now</option>
                    <option value="approval" disabled={!context?.trigger?.canArm}>
                      On acceptance · ask me first
                    </option>
                    <option value="automatic" disabled={!context?.trigger?.canArm}>
                      On acceptance · send automatically
                    </option>
                  </select>
                </label>
              )}
              {task && context && !context.trigger?.canArm && (
                <small>Schedule a handoff on an open, unblocked task.</small>
              )}
              {scheduled && (
                <small>
                  {automatic
                    ? 'Send this exact message once without asking again'
                    : 'Wait for your approval in Scheduled handoffs'}{' '}
                  after the task and all prerequisites are accepted. Future evidence and file changes stay out of
                  the message.
                </small>
              )}
              <label>
                Handoff note
                <textarea
                  rows={3}
                  maxLength={HANDOFF_LIMIT}
                  disabled={busy}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="What’s finished, what’s left, and what should happen next?"
                />
              </label>
              {!task && !note.trim() && <small>Add a note to describe the work.</small>}
              {!scheduled && context?.evidence && (
                <label className="cc-line">
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={evidence}
                    onChange={(e) => setEvidence(e.target.checked)}
                  />
                  Include evidence and file references
                </label>
              )}
              {task && !context && (
                <p role="alert">
                  This step is ambiguous or unavailable. Check its Planning sheet before handing off.
                </p>
              )}
              <strong>{persistent ? 'Handoff 1 · Message preview' : 'Message preview'}</strong>
              <pre aria-label="Handoff preview">{preview}</pre>
              <small>Assignments and stages stay the same.</small>
              {scheduled && (
                <>
                  <label className="cc-line">
                    <input
                      type="checkbox"
                      checked={persist}
                      onChange={(e) => setPersist(e.target.checked)}
                      disabled={busy}
                    />
                    Save workflow across restarts
                  </label>
                  {persistent ? (
                    <>
                      <small>
                        Saved privately on this device. Resumes when this project reopens. Confirm each message to
                        save the full workflow. Use the note to tell each recipient which task to complete.
                      </small>
                      {editors}
                      {last &&
                        next.length === followups.length &&
                        (available(last).length ? (
                          <button
                            disabled={busy}
                            onClick={() =>
                              setFollowups([
                                ...followups,
                                { stepId: '', mode: 'review', automatic: false, note: '' },
                              ])
                            }
                          >
                            Add next handoff
                          </button>
                        ) : (
                          <small>To add another handoff, assign an open task on this sheet to {last.title}.</small>
                        ))}
                    </>
                  ) : (
                    <small>Closing this window cancels the waiting handoff.</small>
                  )}
                </>
              )}
              {preview.length > HANDOFF_LIMIT && (
                <p role="alert">Shorten the handoff by {preview.length - HANDOFF_LIMIT} characters.</p>
              )}
              {stale && (
                <p role="alert">
                  The plan or source changed.{' '}
                  <button
                    disabled={busy}
                    onClick={() => {
                      setDraft({ ...draft, source: identity(row), markdown: task?.expected });
                      setTiming('now');
                      setFollowups([]);
                      setPersist(false);
                      setEvidence(false);
                      setResult(undefined);
                    }}
                  >
                    Reload preview
                  </button>
                </p>
              )}
            </>
          )}
          <div className="cc-line">
            <button onClick={reset} disabled={busy}>
              Cancel
            </button>
            {!!choices.length && (
              <button className="cc-primary" disabled={!valid || busy} onClick={queue}>
                {busy ? 'Awaiting confirmation…' : scheduled ? 'Schedule handoff' : 'Queue handoff'}
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
