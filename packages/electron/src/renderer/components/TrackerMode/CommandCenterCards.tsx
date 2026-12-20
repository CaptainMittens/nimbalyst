import React from 'react';
import { matchesStatus, requestLane, type BoardSession } from './commandCenterSessions';
import { useUsage } from './CommandCenterUsage';

export const lanes = ['Queue', 'In progress', 'Decisions', 'Review', 'Done'] as const;

export function laneFor(row: BoardSession) {
  if (row.activity === 'Needs me') return 'Decisions';
  if (row.activity === 'Running' || row.meta.controls?.queuePaused || matchesStatus(row, 'Blocked'))
    return 'In progress';
  if (row.activity === 'Done' || row.activity === 'Review') return row.activity;
  return 'Queue';
}

export function roleOf({ meta }: BoardSession) {
  return meta.harnessRole?.trim() || (meta.agentRole === 'meta-agent' ? 'Meta-agent' : 'Unassigned');
}

function statusOf(row: BoardSession) {
  if (row.activity === 'Needs me' && row.meta.requests?.length === 1)
    return requestLane(row.meta.requests[0].kind) === 'Questions' ? 'Question' : 'Approval';
  if (row.activity === 'Needs me') return row.activity;
  if (matchesStatus(row, 'Blocked')) return 'Blocked';
  if (row.meta.controls?.queuePaused) return 'Paused';
  if (row.activity === 'Idle' && matchesStatus(row, 'Waiting')) return 'Waiting';
  return row.activity;
}

const minutes = new Intl.NumberFormat(undefined, {
  style: 'unit',
  unit: 'minute',
  unitDisplay: 'narrow',
  maximumFractionDigits: 0,
});
const hours = new Intl.NumberFormat(undefined, {
  style: 'unit',
  unit: 'hour',
  unitDisplay: 'narrow',
  maximumFractionDigits: 1,
});
function SessionTime({ row }: { row: BoardSession }) {
  const { createdAt, updatedAt, recap } = row.meta;
  const end = row.activity === 'Running' ? Date.now() : recap?.updatedAt ?? updatedAt;
  const span = (end - createdAt) / 60000;
  if (!createdAt || !Number.isFinite(span) || span < 0) return null;
  return (
    <small
      title={row.activity === 'Running' ? 'Since the session was created' : 'Session creation to last activity'}
    >
      {span < 1 ? '<1m' : span < 60 ? minutes.format(span) : hours.format(span / 60)}
    </small>
  );
}

export function SessionCounts({ rows }: { rows: BoardSession[] }) {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const state = statusOf(row);
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  return (
    <span className="cc-counts">
      {Array.from(counts, ([state, count]) => (
        <span key={state} className="cc-state" data-state={state}>
          {count} {state.toLowerCase()}
        </span>
      ))}
    </span>
  );
}

export function ColumnHeaders({ rows }: { rows: BoardSession[] }) {
  return (
    <div className="cc-columns cc-column-head">
      {lanes.map((lane) => (
        <div key={lane}>
          {lane}
          <span>{rows.filter((r) => laneFor(r) === lane).length}</span>
        </div>
      ))}
    </div>
  );
}

export type CardProps = {
  row: BoardSession;
  select: (key: string, taskKey?: string) => void;
  context?: boolean;
  variant?: 'board' | 'overview' | 'map' | 'job';
};

export function Card({ row, select, context = false, variant = 'board' }: CardProps) {
  const { meta, tasks } = row;
  const data = useUsage([row]);
  const current =
    tasks.find((t) => !t.accepted && !t.issues.length && !t.waiting.length) ?? tasks.find((t) => !t.accepted);
  const reason =
    row.issues[0] ||
    tasks.find((t) => t.issues.length)?.issues[0] ||
    (current?.waiting.length ? 'Waiting for ' + current.waiting.join(', ') : undefined);
  const title = meta.title;
  const state = statusOf(row);
  const accepted = tasks.filter((t) => t.accepted).length;
  const person = roleOf(row) + ' · ' + meta.provider;
  const count = accepted + '/' + tasks.length;
  const elapsed = <SessionTime row={row} />;
  const status = (
    <span className="cc-state">
      {context ? 'Context · ' : ''}
      {state}
    </span>
  );
  const spend = (
    <small title={'Reported spend · ' + data.period}>
      {data.spend}
      {data.partial ? ' (partial)' : ''}
    </small>
  );
  return (
    <button
      type="button"
      data-variant={variant}
      className="cc-card cc-session"
      data-state={state}
      data-context={context}
      onClick={() => select(row.key)}
      aria-label={[
        title,
        row.project.name,
        state,
        meta.controls?.queuePaused && 'queue paused',
        reason,
        context && 'context',
        person,
        tasks.length > 0 && count + ' tasks accepted',
      ]
        .filter(Boolean)
        .join(', ')}
    >
      {variant === 'overview' ? (
        <>
          <strong>{title}</strong>
          {status}
          <small>{person}</small>
          <small>
            {tasks.length ? count + ' tasks' : 'No tasks'} {elapsed}
          </small>
          {spend}
        </>
      ) : variant === 'map' ? (
        <>
          <span className="cc-between">
            {status}
            {elapsed}
          </span>
          <strong>{meta.title}</strong>
          <small>{person}</small>
        </>
      ) : (
        <>
          <span className="cc-stream">
            {variant === 'job' ? row.project.name : row.stream?.title || 'Independent sessions'}
          </span>
          <strong>{title}</strong>
          <span className="cc-between">
            {status}
            {elapsed}
          </span>
          {reason ? (
            <small className="cc-warning">{reason}</small>
          ) : current ? (
            <small>{current.title}</small>
          ) : null}
          {tasks.length > 0 && (
            <span className="cc-between">
              <progress aria-label="Accepted tasks" value={accepted} max={tasks.length} />
              <small>{count}</small>
            </span>
          )}
          <span className="cc-between">
            <small>{person}</small>
            {spend}
          </span>
        </>
      )}
    </button>
  );
}

export function SessionColumns({ rows, select }: { rows: BoardSession[]; select: CardProps['select'] }) {
  return (
    <div className="cc-columns">
      {lanes.map((lane) => {
        const entries = rows.filter((r) => laneFor(r) === lane);
        return (
          <div className="cc-column" role="group" aria-label={lane} key={lane} data-empty={!entries.length}>
            <h3>
              {lane} · {entries.length}
            </h3>
            {entries.map((row) => (
              <Card key={row.key} row={row} select={select} />
            ))}
          </div>
        );
      })}
    </div>
  );
}

export function Overview({ rows, select }: { rows: BoardSession[]; select: CardProps['select'] }) {
  const streams = new Map(rows.map((r) => [r.stream?.id, r.stream?.title || 'Independent sessions']));
  return (
    <div className="cc-overview">
      {Array.from(streams, ([id, label]) => (
        <section key={id ?? ''}>
          <h3>{label}</h3>
          {rows
            .filter((r) => r.stream?.id === id)
            .map((row) => (
              <Card key={row.key} variant="overview" row={row} select={select} />
            ))}
        </section>
      ))}
    </div>
  );
}
