import React, { useState, useRef } from 'react';
import { useSetAtom } from 'jotai';
import {
  AUTOMATION_CHANNEL,
  acceptedContext,
  handoffPrompt,
  planningContext,
  HANDOFF_LIMIT,
  type HandoffResult,
  type HandoffSession,
  type WorkflowStep,
} from '../../../shared/commandCenterHandoff';
import { workflowNodes, workflowConflict, type WorkflowLayout } from '../../../shared/visualWorkflow';
import { WorkflowRoute, type WorkflowCard } from './WorkflowRoute';
import { identity, matches } from './CommandCenterHandoff';
import { handoffRevisionAtom } from './useRestoreHandoffs';
import { sessionKey, type BoardSession, type BoardTask } from './commandCenterSessions';

interface Props {
  active: boolean;
  visible: BoardSession[];
  records: Map<string, BoardSession>;
  select: (key: string, taskKey?: string) => void;
  refresh: () => void;
}
interface Entry {
  row: BoardSession;
  task: BoardTask;
}
interface Draft {
  session: HandoffSession;
  title: string;
  mode: 'continue' | 'review';
  note: string;
  automatic: boolean;
}
function choices(rows: BoardSession[]) {
  return rows
    .filter((row) => !row.meta.remoteHostDeviceId)
    .flatMap((row) =>
      row.tasks
        .filter(
          (t) =>
            !t.accepted &&
            !t.assignmentLock &&
            !t.issues.length &&
            t.step.stage !== 'blocked' &&
            (t.assignments.some((a) => a.id === row.meta.id) ||
              (!t.assignments.length && row.meta.id === t.coordinatorSessionId)),
        )
        .map((task) => ({ row, task })),
    );
}
function draft({ row, task }: Entry): Draft {
  return { session: identity(row), title: task.title, mode: 'continue', note: '', automatic: false };
}

export function WorkflowBuilder(props: Props) {
  const [start, setStart] = useState<Entry>();
  if (!props.active && !start) return null;
  const options = choices(props.visible);
  return (
    <section aria-label="Workflow builder" className="cc-workflow" hidden={!props.active}>
      {start ? (
        <Editor {...props} start={start} reset={() => setStart(undefined)} />
      ) : (
        <div className="cc-board">
          <h2>Workflow builder</h2>
          <p>
            Start with a Planning task. Link the next session, split work into parallel paths or send a break-off
            that can finish independently.
          </p>
          {options.length ? (
            <label>
              Starting task
              <select value="" onChange={(e) => setStart(options[Number(e.target.value)])}>
                <option value="" disabled>
                  Choose a project, task and session
                </option>
                {options.map(({ row, task }, i) => (
                  <option key={i} value={i}>
                    {row.project.name} · {task.sheetTitle} · {task.title} · {row.meta.title}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p>No available tasks. Check your filters or add open tasks to a local Planning sheet.</p>
          )}
        </div>
      )}
    </section>
  );
}

function Editor({ start, reset, records, select, refresh }: Props & { start: Entry; reset: () => void }) {
  const { coordinatorSessionId, sheetTitle } = start.task;
  const { path, name } = start.row.project;
  const root = start.task.step.id;
  const [layout, setLayout] = useState<WorkflowLayout>([[{ independent: false, tasks: [root] }]]);
  const [drafts, setDrafts] = useState(() => new Map([[root, draft(start)]]));
  const [selected, choose] = useState(root);
  const [candidate, pick] = useState('');
  const [preview, simulate] = useState(false);
  const [done, accept] = useState<string[]>([]);
  const [approved, approve] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [result, report] = useState<HandoffResult>();
  const invalidate = useSetAtom(handoffRevisionAtom);
  const options = choices([...records.values()].filter((row) => row.project.path === path)).filter(
    (e) => e.task.coordinatorSessionId === coordinatorSessionId,
  );
  const available = options.filter((e) => !drafts.has(e.task.step.id));
  const key = ({ task, row }: Entry) => JSON.stringify([task.step.id, row.key]);
  const adding = available.find((e) => key(e) === candidate) ?? available[0];
  const nodes = workflowNodes(layout);
  const index = nodes.findIndex((n) => n.id === selected);
  const node = nodes[index];
  const group = layout[node.stage];
  const lane = group[node.lane];
  const required = group.filter((l) => !l.independent);
  const entry = drafts.get(selected)!;
  const row = records.get(sessionKey(path, entry.session.id));
  const current = row?.tasks.find(
    (t) => t.coordinatorSessionId === coordinatorSessionId && t.step.id === selected,
  );
  const markdown = options[0]?.task.expected ?? '';
  const getContext = React.useMemo(() => planningContext(markdown), [markdown]);
  const requirements = new Map<string, string[]>();
  const cards = new Map<string, WorkflowCard>();
  const steps: WorkflowStep[] = [];
  let problem = '';
  for (const { id, parents, label } of nodes) {
    const d = drafts.get(id)!;
    const live = options.find((e) => e.task.step.id === id && matches(d.session, e.row));
    const t = getContext({ stepId: id, coordinatorSessionId }, d.session.id)?.trigger;
    if (!live || live.task.title !== d.title || !t?.canArm)
      problem ||=
        'Step ' + label + ' changed or is no longer available. Review the Planning task before scheduling.';
    requirements.set(id, t?.required ?? []);
    if (parents.length) {
      const source = drafts.get(parents[0])!.session;
      const task = { coordinatorSessionId, stepId: parents[0] };
      const trigger = getContext(task, source.id)?.trigger;
      if (source.id === d.session.id)
        problem ||=
          'Step ' + label + ' needs a different receiving session. Choose another participant or move this task.';
      const note = [
        'Task ' + id + ' · ' + d.title,
        'After acceptance of ' + parents.map((p) => p + ' · ' + drafts.get(p)!.title).join(' + '),
        d.note.trim(),
      ]
        .filter(Boolean)
        .join('\n');
      const request = {
        workspacePath: path,
        task,
        source,
        target: d.session,
        mode: d.mode,
        note,
        includeEvidence: false,
      };
      const text = handoffPrompt(request, acceptedContext(trigger?.identity ?? ''));
      if (text.length > HANDOFF_LIMIT) problem ||= 'Shorten the handoff for step ' + label + '.';
      steps.push({ request: { ...request, preview: text }, automatic: d.automatic });
    }
    const status = preview
      ? done.includes(id)
        ? 'Accepted'
        : !parents.every((p) => done.includes(p))
        ? 'Waiting'
        : id === root || d.automatic || approved.includes(id)
        ? 'Running'
        : 'Needs approval'
      : id === root
      ? 'Start'
      : d.automatic
      ? 'Automatic'
      : 'Ask first';
    cards.set(id, {
      status,
      session: d.session.title + ' · ' + d.session.provider,
      title: d.title,
      automatic: d.automatic,
    });
  }
  problem ||= workflowConflict(nodes, requirements) ?? '';
  const status = cards.get(selected)!.status;
  const resetPreview = (on: boolean) => {
    simulate(on);
    accept([]);
    approve([]);
    choose(root);
    report(undefined);
  };
  function update(changes: Partial<Draft>) {
    setDrafts(new Map(drafts).set(selected, { ...entry, ...changes }));
    report(undefined);
  }
  function add(kind: 'next' | 'split' | 'side' | 'extend') {
    if (!adding) return;
    const id = adding.task.step.id;
    const next = structuredClone(layout);
    const branch = { tasks: [id], independent: kind === 'side' };
    if (kind === 'next') next.push([branch]);
    else if (kind === 'extend') next[node.stage][node.lane].tasks.splice(node.offset + 1, 0, id);
    else next[node.stage].push(branch);
    setLayout(next);
    setDrafts(new Map(drafts).set(id, draft(adding)));
    choose(id);
    pick('');
    report(undefined);
  }
  function remove() {
    const next = structuredClone(layout);
    const stage = next[node.stage];
    const tasks = stage[node.lane].tasks;
    tasks.splice(node.offset, 1);
    if (!tasks.length) stage.splice(node.lane, 1);
    if (!stage.length) next.splice(node.stage, 1);
    const remaining = new Map(drafts);
    remaining.delete(selected);
    setLayout(next);
    setDrafts(remaining);
    choose(node.parents[0]);
    report(undefined);
  }
  function swap(from: string, to: string) {
    if (from === to || from === root || to === root || !drafts.has(from) || !drafts.has(to)) return;
    setLayout(
      layout.map((stage) =>
        stage.map((l) => ({ ...l, tasks: l.tasks.map((t) => (t === from ? to : t === to ? from : t)) })),
      ),
    );
    choose(from);
    report(undefined);
  }
  async function schedule() {
    if (!steps.length || pending.current || problem || preview) return;
    pending.current = true;
    setBusy(true);
    report(undefined);
    try {
      const response: HandoffResult = await window.electronAPI.invoke(AUTOMATION_CHANNEL, {
        action: 'arm',
        persistent: true,
        layout,
        titles: nodes.map((n) => drafts.get(n.id)!.title),
        ...steps[0],
        next: steps.slice(1),
      });
      report(response);
      if (response.success) refresh();
    } catch {
      report({ success: false, message: 'Check Scheduled handoffs before trying again.' });
    } finally {
      pending.current = false;
      setBusy(false);
      invalidate((n) => n + 1);
    }
  }
  const complete = nodes.every((n) => n.independent || done.includes(n.id));
  const waiting = required.filter((l) => !done.includes(l.tasks[l.tasks.length - 1]));
  const nextRequired = layout[node.stage + 1]?.find((l) => !l.independent);
  const fixed = !lane.independent && required.length === 1;
  const split = layout.filter((stage) => stage.length > 1).length;
  const side = layout.flat().filter((l) => l.independent).length;
  if (result?.success)
    return (
      <div className="cc-line">
        <p role="status">{result.message}</p>
        <button onClick={reset}>New workflow</button>
      </div>
    );
  return (
    <fieldset disabled={busy} className="wf-editor">
      <header className="cc-line">
        <div>
          <h2>{sheetTitle}</h2>
          <small>
            {name} · {new Set([...drafts.values()].map((d) => d.session.id)).size} sessions · {split}{' '}
            {split === 1 ? 'split' : 'splits'} · {side} {side === 1 ? 'break-off' : 'break-offs'}
          </small>
        </div>
        <div className="cc-line">
          <button aria-pressed={!preview} onClick={() => simulate(false)}>
            Edit workflow
          </button>
          <button aria-pressed={preview} disabled={!steps.length || !!problem} onClick={() => resetPreview(true)}>
            {preview ? 'Restart preview' : 'Run preview'}
          </button>
          <button onClick={reset}>New workflow</button>
        </div>
      </header>
      {problem && <p role="alert">{problem}</p>}
      {result && <p role="alert">{result.message}</p>}
      <div className="wf-grid">
        <div>
          <WorkflowRoute
            layout={layout}
            cards={cards}
            selected={selected}
            choose={choose}
            swap={preview ? undefined : swap}
          />
          <p>
            {preview
              ? 'Simulation only. No sessions will start. Assumes external prerequisites are accepted.'
              : 'Select a card to edit it. Drag two handoff cards to swap them or use the move buttons.'}
          </p>
        </div>
        <aside className="wf-inspector">
          <div className="wf-title">
            <strong>
              Step {node.label} · {node.independent ? 'Break-off' : 'Required'}
            </strong>
            <small>{status}</small>
          </div>
          <h2>{entry.title}</h2>
          <small>
            {node.parents.length
              ? 'After ' + node.parents.map((p) => drafts.get(p)!.title).join(' + ')
              : 'Starts when this task and its prerequisites are accepted in Planning.'}
          </small>
          {preview ? (
            <>
              <p>
                {entry.session.title} · {entry.session.provider}
              </p>
              {group.length > 1 && (
                <div className="cc-board">
                  {node.independent ? 'This path ends independently. ' : ''}
                  {waiting.length + ' of ' + required.length + ' required paths still open. '}
                  {nextRequired &&
                    (waiting.length
                      ? drafts.get(nextRequired.tasks[0])!.title + ' waits for every required path.'
                      : 'The join is open. Break-offs can finish later.')}
                </div>
              )}
              {complete && (
                <strong role="status">
                  {done.length === nodes.length
                    ? 'All paths complete.'
                    : 'Required tasks complete. Break-offs can continue.'}
                </strong>
              )}
              {status === 'Needs approval' && (
                <button className="cc-primary" onClick={() => approve([...approved, selected])}>
                  Approve handoff
                </button>
              )}
              {status === 'Running' && (
                <button
                  className="cc-primary"
                  onClick={() => {
                    const accepted = [...done, selected];
                    accept(accepted);
                    const next =
                      nodes.find(
                        (n) =>
                          !accepted.includes(n.id) &&
                          !n.independent &&
                          n.parents.every((p) => accepted.includes(p)),
                      ) ??
                      nodes.find((n) => !accepted.includes(n.id) && n.parents.every((p) => accepted.includes(p)));
                    if (next) choose(next.id);
                  }}
                >
                  Accept task &amp; continue
                </button>
              )}
              <button onClick={() => simulate(false)}>Edit this path</button>
            </>
          ) : (
            <>
              <label>
                Assigned session
                <select
                  value={entry.session.id}
                  onChange={(e) => {
                    const selectedRow = records.get(sessionKey(path, e.target.value));
                    if (selectedRow) update({ session: identity(selectedRow) });
                  }}
                >
                  {options
                    .filter((e) => e.task.step.id === selected)
                    .map(({ row: r }) => (
                      <option key={r.key} value={r.meta.id}>
                        {r.meta.title} · {r.meta.provider}
                      </option>
                    ))}
                </select>
              </label>
              {row && current && (
                <button onClick={() => select(row.key, current.key)}>Inspect Planning task</button>
              )}
              {index > 0 && (
                <>
                  {group.length > 1 && (
                    <label>
                      Path behavior
                      <select
                        disabled={fixed}
                        value={lane.independent ? 'side' : 'required'}
                        onChange={(e) => {
                          const next = structuredClone(layout);
                          next[node.stage][node.lane].independent = e.target.value === 'side';
                          setLayout(next);
                          report(undefined);
                        }}
                      >
                        <option value="required">Required · rejoins</option>
                        <option value="side">Break-off · no wait</option>
                      </select>
                    </label>
                  )}
                  <label>
                    Purpose
                    <select
                      value={entry.mode}
                      onChange={(e) => update({ mode: e.target.value === 'review' ? 'review' : 'continue' })}
                    >
                      <option value="continue">Continue work</option>
                      <option value="review">Review only</option>
                    </select>
                  </label>
                  <label>
                    Approval
                    <select
                      value={entry.automatic ? 'auto' : 'ask'}
                      onChange={(e) => update({ automatic: e.target.value === 'auto' })}
                    >
                      <option value="ask">Ask me first</option>
                      <option value="auto">Automatic</option>
                    </select>
                  </label>
                  <label>
                    Instructions
                    <textarea rows={3} value={entry.note} onChange={(e) => update({ note: e.target.value })} />
                  </label>
                  <div className="cc-line">
                    <button disabled={index < 2} onClick={() => swap(selected, nodes[index - 1].id)}>
                      Move earlier
                    </button>
                    <button
                      disabled={index === nodes.length - 1}
                      onClick={() => swap(selected, nodes[index + 1].id)}
                    >
                      Move later
                    </button>
                    <button disabled={fixed && group.length > 1 && lane.tasks.length === 1} onClick={remove}>
                      Remove task
                    </button>
                  </div>
                </>
              )}
            </>
          )}
          {index > 0 && (
            <details key={String(preview)} open={preview}>
              <summary>Exact handoff message</summary>
              <pre>{steps[index - 1].request.preview}</pre>
            </details>
          )}
          {!preview && (
            <>
              <hr />
              {adding ? (
                <>
                  <label>
                    Task to add
                    <select value={key(adding)} onChange={(e) => pick(e.target.value)}>
                      {available.map((e) => (
                        <option key={key(e)} value={key(e)}>
                          {e.task.title} · {e.row.meta.title}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="cc-line">
                    <button onClick={() => add('next')}>Add next step</button>
                    {index > 0 && (
                      <>
                        <button onClick={() => add('split')}>Split step</button>
                        <button onClick={() => add('side')}>Add break-off</button>
                        <button onClick={() => add('extend')}>Extend this path</button>
                      </>
                    )}
                  </div>
                  <small>
                    {index
                      ? 'Split and break-off start alongside this path. Extend adds a task after this one.'
                      : 'Add a next step, then select it to create parallel paths.'}
                  </small>
                </>
              ) : (
                <small>No unused tasks. Add more open tasks to this Planning sheet to extend the route.</small>
              )}
              <button
                className="cc-primary"
                disabled={!steps.length || !!problem || !!result?.success}
                onClick={schedule}
              >
                {busy ? 'Confirming…' : 'Schedule workflow'}
              </button>
              <small>
                Confirm every message to save on this device. Each session uses its own checkout and permissions.
              </small>
            </>
          )}
        </aside>
      </div>
      {preview && (
        <details>
          <summary>Activity · {done.length} accepted</summary>
          <ol>
            {done.map((id) => (
              <li key={id}>{drafts.get(id)?.title} accepted</li>
            ))}
          </ol>
        </details>
      )}
    </fieldset>
  );
}
