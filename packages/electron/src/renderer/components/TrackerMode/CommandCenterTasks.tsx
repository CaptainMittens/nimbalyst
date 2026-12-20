import React, { useLayoutEffect, useRef, useState } from 'react';
import { RUN_SHEET_CHANNELS, type MoveStepRequest, type MoveStepResult } from '../../../shared/runSheet';
import type { BoardSession, BoardTask } from './commandCenterSessions';

export const taskStatuses = ['Ready', 'In progress', 'Waiting', 'Blocked', 'Accepted'] as const;

function statusOf(task: BoardTask) {
  if (task.issues.length) return 'Blocked';
  if (task.waiting.length) return 'Waiting';
  if (task.accepted) return 'Accepted';
  return task.stage || task.step.progress ? 'In progress' : 'Ready';
}

interface Card {
  task: BoardTask;
  row: BoardSession;
}
interface Proposal extends Card {
  stage: string | null;
}
type Inspect = (key: string, taskKey: string) => void;

function ConfirmMove({
  proposal,
  stale,
  close,
  refresh,
}: {
  proposal: Proposal;
  stale: boolean;
  close: () => void;
  refresh: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { row, task, stage } = proposal;
  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);

  async function save() {
    if (busy || stale || error) return;
    setBusy(true);
    try {
      const request: MoveStepRequest = {
        workspacePath: row.project.path,
        coordinatorSessionId: task.coordinatorSessionId,
        stepId: task.step.id,
        stage,
        expected: task.expected,
      };
      const result: MoveStepResult = await window.electronAPI.invoke(RUN_SHEET_CHANNELS.moveStep, request);
      if (result.success) close();
      else setError(result.message);
    } catch {
      setError('Could not confirm the move. Check the refreshed board before trying again.');
    } finally {
      setBusy(false);
      refresh();
    }
  }
  const warning = error || (!busy && stale && 'This plan changed. Review the updated task before moving it.');
  return (
    <dialog
      ref={dialog}
      aria-label="Move Planning task"
      className="cc-inspector"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
    >
      <small>
        {row.project.name} / {task.sheetTitle} · Step {task.step.id}
      </small>
      <h2>{task.title}</h2>
      <div className="cc-line">
        <strong>{task.stage ?? 'Queue'}</strong> → <strong>{stage ?? 'Queue'}</strong>
      </div>
      <p>This updates the stage of one Planning step. Session activity and assignments stay the same.</p>
      {warning && <p role="alert">{warning}</p>}
      <div className="cc-line">
        <button disabled={busy} onClick={close}>
          {warning ? 'Close' : 'Cancel'}
        </button>
        {!warning && (
          <button disabled={busy} onClick={save}>
            {busy ? 'Saving…' : 'Confirm move'}
          </button>
        )}
      </div>
    </dialog>
  );
}

function Workflow({
  cards,
  select,
  propose,
}: {
  cards: Card[];
  select: Inspect;
  propose: (move: Proposal) => void;
}) {
  const source = useRef<Card | null>(null);
  const [target, setTarget] = useState<number>();
  const { stages, acceptedAt } = cards[0].task;
  const lanes = [null, ...new Set(stages)];
  const buckets = new Map(lanes.map((stage) => [stage, [] as Card[]]));
  for (const card of cards) buckets.get(card.task.stage)!.push(card);
  function clear() {
    source.current = null;
    setTarget(undefined);
  }
  return (
    <div className="cc-task-lanes">
      {lanes.map((stage, index) => {
        const items = buckets.get(stage)!;
        const label = stage ?? 'Queue';
        return (
          <section
            className="cc-task-lane"
            key={index}
            aria-label={label}
            data-target={index === target}
            onDragOver={(event) => {
              if (!source.current || source.current.task.stage === stage) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              setTarget(index);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setTarget(undefined);
            }}
            onDrop={(event) => {
              const card = source.current;
              if (!card) return;
              event.preventDefault();
              clear();
              if (card.task.stage !== stage) propose({ ...card, stage });
            }}
          >
            <header>
              <h3>
                {index + 1} · {label} <span>{items.length}</span>
              </h3>
              {stage === acceptedAt && <small>Acceptance starts here</small>}
            </header>
            {!items.length && <p>Empty</p>}
            {items.map((card) => {
              const { row, task } = card;
              const status = statusOf(task);
              const reason =
                task.waiting.length && !task.issues.length
                  ? 'Waiting for ' + task.waiting.join(', ')
                  : task.moveLock;
              return (
                <article key={task.key} className="cc-task" data-state={status}>
                  <button
                    className="cc-card"
                    draggable={!task.moveLock}
                    onDragStart={(event) => {
                      if (task.moveLock) {
                        event.preventDefault();
                        return;
                      }
                      source.current = card;
                      event.dataTransfer.setData('text/plain', task.key);
                      event.dataTransfer.effectAllowed = 'move';
                    }}
                    onDragEnd={clear}
                    onClick={() => select(row.key, task.key)}
                  >
                    <span className="cc-state">
                      {status}
                      {!task.accepted && task.step.progress !== undefined && ' · ' + task.step.progress + '%'}
                    </span>
                    <strong>{task.title}</strong>
                    <small>
                      {row.project.name} · {task.sheetTitle} · #{task.step.id}
                    </small>
                    <small>
                      {!task.assignments.length
                        ? 'Unassigned'
                        : task.assignments.map((person, i) => (
                            <span className="cc-assignee" key={person.id}>
                              {task.assignments.length > 1 && (i ? 'With · ' : 'Owner · ')}
                              {person.label ?? 'Unavailable'}
                            </span>
                          ))}
                    </small>
                    {reason && <small className="cc-warning">{reason}</small>}
                  </button>
                  {!task.moveLock && (
                    <label>
                      Move
                      <select
                        aria-label={'Move ' + task.title}
                        value={index}
                        onChange={(event) => {
                          const to = lanes[Number(event.target.value)];
                          if (to !== stage) propose({ ...card, stage: to });
                        }}
                      >
                        {lanes.map((name, i) => (
                          <option key={i} value={i}>
                            {name ?? 'Queue'}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </article>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}

export function CommandCenterTasks({
  rows,
  representatives,
  filter,
  select,
  refresh,
}: {
  rows: BoardSession[];
  representatives: Map<string, BoardSession>;
  filter: string;
  select: Inspect;
  refresh: () => void;
}) {
  const [proposal, setProposal] = useState<Proposal>();
  const workflows = new Map<string, Card[]>();
  let count = 0;
  let total = 0;
  let withoutTasks = 0;
  let sharedElsewhere = false;
  const members = new Set(rows);
  let current = false;
  for (const row of rows) {
    if (!row.tasks.length) withoutTasks++;
    for (const task of row.tasks) {
      if (representatives.get(task.key) !== row) {
        if (!members.has(representatives.get(task.key)!)) sharedElsewhere = true;
        continue;
      }
      total++;
      if (filter && statusOf(task) !== filter) continue;
      count++;
      if (
        proposal?.task.key === task.key &&
        proposal.row.key === row.key &&
        proposal.task.expected === task.expected
      )
        current = true;
      const key = JSON.stringify([task.stages, task.acceptedAt]);
      const cards = workflows.get(key) ?? [];
      cards.push({ row, task });
      workflows.set(key, cards);
    }
  }
  return (
    <>
      <p>
        {count} of {total} tasks
        {withoutTasks > 0 &&
          ' · ' + withoutTasks + (withoutTasks === 1 ? ' session' : ' sessions') + ' without Planning steps'}
      </p>
      {sharedElsewhere && (
        <p>Shared work is shown once in another workstream. Choose Group by → Project to see it together.</p>
      )}
      {!total && sharedElsewhere ? null : !total ? (
        <p>Add steps to a Planning run sheet to see task cards here.</p>
      ) : !count ? (
        <p>No tasks match this status.</p>
      ) : (
        Array.from(workflows, ([key, cards], i) => (
          <React.Fragment key={key}>
            {workflows.size > 1 && (
              <h3>
                Workflow {i + 1} · {cards[0].task.stages.join(' → ')}
              </h3>
            )}
            <Workflow cards={cards} select={select} propose={setProposal} />
          </React.Fragment>
        ))
      )}
      {proposal && (
        <ConfirmMove proposal={proposal} stale={!current} close={() => setProposal(undefined)} refresh={refresh} />
      )}
    </>
  );
}
