import React, { useEffect, useRef, useState } from 'react';
import { RECAP_CHANNEL, type ReviewEntry, type ReviewResponse } from '../../../shared/commandCenterRecap';
import type { BoardSession, Snapshot } from './commandCenterSessions';

function capture({ key, meta, issues, tasks, checks }: BoardSession): ReviewEntry {
  return {
    id: meta.id,
    updatedAt: meta.recap?.updatedAt ?? meta.updatedAt,
    phase: meta.phase ?? '',
    prompt: !!meta.hasPendingInteractivePrompt,
    requestKeys: (meta.requests ?? []).map((request) => request.key).sort(),
    paused: !!meta.controls?.queuePaused,
    issues: [...new Set(issues)].sort(),
    accepted: tasks
      .filter((t) => t.ownerKey === key && t.accepted)
      .map((t) => t.title)
      .sort(),
    checks: [...new Map(checks.map((c) => [c.key, c])).values()].sort((a, b) => a.key.localeCompare(b.key)),
  };
}

function changes(entry: ReviewEntry, previous: ReviewEntry | undefined, baseline: boolean) {
  const details = entry.issues.filter((issue) => !previous?.issues.includes(issue));
  const previousKeys = new Set(previous?.requestKeys);
  const added = entry.requestKeys.filter((key) => !previousKeys.has(key)).length;
  const currentKeys = new Set(entry.requestKeys);
  const removed = [...previousKeys].filter((key) => !currentKeys.has(key)).length;
  if (added) details.push(added === 1 ? 'New request' : added + ' new requests');
  else if (entry.prompt && !previous?.prompt) details.push('Decision pending');
  const priority = details.length > 0;
  let outcome = entry.phase === 'complete' && previous?.phase !== 'complete';
  if (outcome) details.push('Session marked complete');
  for (const title of entry.accepted) {
    if (!previous?.accepted.includes(title)) {
      outcome = true;
      details.push('Accepted · ' + title);
    }
  }
  for (const check of entry.checks) {
    const old = previous?.checks.find((c) => c.key === check.key);
    if (
      check.result !== 'green' ||
      (old?.result === 'green' && old.at === check.at && old.summary === check.summary)
    )
      continue;
    const label =
      old?.result === 'red'
        ? 'Recovered · ' + check.repo + ' · ' + (old.summary || 'Failed check') + ' → '
        : 'Passed · ' + check.repo + ' · ';
    details.push(label + (check.summary || 'Check passed'));
    outcome = true;
  }
  if (removed && (currentKeys.size || !entry.prompt)) {
    details.push(removed === 1 ? 'Request closed' : removed + ' requests closed');
  } else if (previous?.prompt && !entry.prompt) details.push('Request closed');
  if (entry.paused !== (previous?.paused ?? false)) details.push(entry.paused ? 'Queue paused' : 'Queue resumed');
  if (previous && previous.phase !== entry.phase && entry.phase !== 'complete')
    details.push('Phase changed · ' + (entry.phase || 'Unassigned'));
  if (!previous && !baseline) details.push('Not previously reviewed');
  if (!details.length && previous && JSON.stringify(previous) !== JSON.stringify(entry))
    details.push('Session updated');
  if (!details.length && !previous) details.push('Current session');
  return { details, rank: priority ? 0 : outcome ? 1 : 2 };
}

interface Props {
  account: string | null;
  snapshot: Snapshot;
  visible: BoardSession[];
  select: (key: string) => void;
}

async function review(
  account: string | null,
  workspacePath: string,
  request: { action: 'read' } | { action: 'mark'; revision: number; entries: ReviewEntry[] },
): Promise<ReviewResponse> {
  try {
    const result: ReviewResponse = await window.electronAPI.invoke(RECAP_CHANNEL, {
      account,
      workspacePath,
      ...request,
    });
    if (result?.success === true || result?.success === false) return result;
  } catch {
    // The project or renderer connection may have closed.
  }
  return { success: false, message: 'Review unavailable. Load the latest recap to try again.' };
}

type Captured = { row: BoardSession; entry: ReviewEntry };

function ProjectReview({
  account,
  items,
  select,
}: {
  account: string | null;
  items: Captured[];
  select: Props['select'];
}) {
  const { name, path } = items[0].row.project;
  const [saved, setSaved] = useState<ReviewResponse>();
  const [saving, setSaving] = useState(false);
  const lock = useRef(false);
  useEffect(() => {
    let disposed = false;
    void review(account, path, { action: 'read' }).then((value) => {
      if (!disposed) setSaved(value);
    });
    return () => {
      disposed = true;
    };
  }, [account, path]);

  if (!saved) return <p role="status">Checking {name}…</p>;
  if (!saved.success)
    return (
      <p role="alert">
        {name} · {saved.message}
      </p>
    );
  const prior = new Map(saved.entries.map((e) => [e.id, e]));
  const baseline = saved.revision === 0;
  const changed = items
    .map((item) => ({ ...item, ...changes(item.entry, prior.get(item.entry.id), baseline) }))
    .filter((item) => item.details.length)
    .sort((a, b) => a.rank - b.rank || b.entry.updatedAt - a.entry.updatedAt);

  async function markSeen() {
    if (lock.current || !saved?.success || !changed.length) return;
    lock.current = true;
    setSaving(true);
    const next = await review(account, path, {
      action: 'mark',
      revision: saved.revision,
      entries: changed.map((item) => item.entry),
    });
    setSaved(next);
    setSaving(false);
    lock.current = false;
  }

  return (
    <section className="cc-board cc-review-project" aria-label={name}>
      <div className="cc-line">
        <div>
          <h3 title={path}>
            {name} · {changed.length} {changed.length === 1 ? 'session' : 'sessions'}
          </h3>
          {saved.lastReviewedAt && (
            <small>Last marked seen · {new Date(saved.lastReviewedAt).toLocaleString()}</small>
          )}
        </div>
        {changed.length > 0 && (
          <button disabled={saving} onClick={markSeen} aria-label={'Mark seen for ' + name}>
            {saving ? 'Saving…' : 'Mark seen'}
          </button>
        )}
      </div>
      {baseline && <p>First review · Current sessions establish your starting point.</p>}
      {!changed.length && <p>Caught up for this view. Open requests stay in Needs me.</p>}
      {changed.map(({ row, details, rank }) => (
        <button
          type="button"
          key={row.key}
          className="cc-card"
          data-state={rank === 0 ? 'Needs me' : rank === 1 ? 'Accepted' : undefined}
          onClick={() => select(row.key)}
        >
          <strong>{row.meta.title}</strong>
          {details.map((detail, index) => (
            <span key={index}>{detail}</span>
          ))}
          <small>
            {row.meta.provider} · {row.activity} · Inspect session →
          </small>
        </button>
      ))}
    </section>
  );
}

export function CommandCenterRecap({ account, snapshot, visible, select }: Props) {
  // Hold the exact observations shown at open. Authorization and availability
  // still come from the live board, even when the inspector is open.
  function captureView() {
    const excluded = new Set(snapshot.partialSheets.map((p) => p.path));
    return {
      at: snapshot.updated,
      items: visible.filter((row) => !excluded.has(row.project.path)).map((row) => ({ row, entry: capture(row) })),
    };
  }
  const [frame, setFrame] = useState(captureView);
  const [generation, setGeneration] = useState(0);
  const current = new Map(visible.map((row) => [row.key, row]));
  const incomplete = new Set(snapshot.partialSheets.map((p) => p.path));
  const groups = new Map<string, Captured[]>();
  let newer = current.size !== frame.items.length;
  for (const item of frame.items) {
    const path = item.row.project.path;
    const live = current.get(item.row.key);
    if (!live || incomplete.has(path)) {
      newer = true;
      continue;
    }
    if (JSON.stringify(item.entry) !== JSON.stringify(capture(live))) newer = true;
    const list = groups.get(path) ?? [];
    list.push(item);
    groups.set(path, list);
  }

  return (
    <section className="cc-recap">
      <div className="cc-line">
        <h2>Since my last visit</h2>
        <button
          onClick={() => {
            setFrame(captureView());
            setGeneration((n) => n + 1);
          }}
        >
          Load latest
        </button>
      </div>
      <p>
        Through {frame.at.toLocaleString()} · Mark seen covers only the sessions shown for that project. Select a
        result to inspect its source.
      </p>
      {newer && (
        <p role="status" className="cc-warning">
          Newer changes or availability updates are waiting. Load latest to review them.
        </p>
      )}
      {!groups.size && <p>No sessions available for review in this view.</p>}
      {Array.from(groups, ([path, items]) => (
        <ProjectReview key={JSON.stringify([generation, path])} account={account} items={items} select={select} />
      ))}
    </section>
  );
}
