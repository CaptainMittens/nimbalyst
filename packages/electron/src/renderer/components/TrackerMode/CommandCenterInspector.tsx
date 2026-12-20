import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { RequestCard, useOpenBoardSession } from './CommandCenterInbox';
import { isUnresolvedFinding, parseRunSheet, runSheetDependencies } from '@nimbalyst/runtime/core/runSheet';
import { RUN_SHEET_CHANNELS, type RunSheetResolveResult } from '../../../shared/runSheet';
import { sessionKey, type BoardSession } from './commandCenterSessions';
import { UsageLine } from './CommandCenterUsage';
import { CommandCenterAssignments } from './CommandCenterAssignments';
import { CommandCenterHandoff } from './CommandCenterHandoff';
import { SessionActions } from './SessionActions';
import { CheckEvidence, SessionChanges } from './CommandCenterEvidence';

async function readPlan(row: BoardSession, signal: AbortSignal) {
  const result: RunSheetResolveResult = await window.electronAPI.invoke(RUN_SHEET_CHANNELS.resolve, {
    workspacePath: row.project.path,
    sessionId: row.meta.id,
  });
  if (signal.aborted || !result.filePath) return null;
  const file = await window.electronAPI.readFileContent(result.filePath);
  if (!file?.success || file.isBinary) throw new Error('Run sheet unavailable');
  const doc = parseRunSheet(file.content);
  if (!doc.isRunSheet) throw new Error('Invalid run sheet');
  return { doc, tasks: runSheetDependencies(doc), coordinator: result.coordinatorSessionId };
}

interface Selection {
  row: BoardSession;
  records: Map<string, BoardSession>;
  select: (key: string, taskKey?: string) => void;
}

function Plan({ row, records, select }: Selection) {
  const [plan, setPlan] = useState<Awaited<ReturnType<typeof readPlan>> | 'error'>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    // The parent keys this component by session. Keep the current evidence
    // visible while the same session's updated sheet is being checked.
    readPlan(row, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setPlan(value);
      },
      () => {
        if (!controller.signal.aborted) setPlan('error');
      },
    );
    return () => controller.abort();
  }, [row, retry]);

  if (plan === undefined) return <p role="status">Checking for a run sheet…</p>;
  if (plan === 'error')
    return (
      <p role="alert">
        Run sheet unavailable. <button onClick={() => setRetry((n) => n + 1)}>Retry</button>
      </p>
    );
  if (!plan) return <p>No Planning run sheet found for this session.</p>;
  const { doc, tasks, coordinator } = plan;
  return (
    <section className="cc-plan">
      <h3>
        {doc.title || 'Run sheet'}
        {tasks.length > 0 && (
          <>
            {' '}
            · {tasks.filter((task) => task.accepted).length} of {tasks.length} accepted
          </>
        )}
      </h3>
      {doc.goal && <p>{doc.goal}</p>}
      {doc.errors.length > 0 && (
        <p role="alert">Some run sheet sections could not be read. Progress is partial.</p>
      )}
      {doc.questions
        .filter((q) => !q.sealed)
        .map((q, i) => (
          <p className="cc-warning" key={i}>
            Question · {q.ask}
          </p>
        ))}
      {doc.ship
        .flatMap((block) => block.repos)
        .map((repo, i) => (
          <CheckEvidence key={JSON.stringify([i, coordinator, repo])} repo={repo} row={row} />
        ))}
      <ol>
        {tasks.map(({ step, state }, index) => {
          const ownerId = step.owner === 'this' ? coordinator : step.owner;
          const owner = ownerId && records.get(sessionKey(row.project.path, ownerId));
          return (
            <li key={index}>
              <strong>{step.title || step.id}</strong> · {state}
              {owner &&
                (owner.key === row.key ? (
                  <small> This session</small>
                ) : (
                  <button onClick={() => select(owner.key)}>Owner · {owner.meta.title}</button>
                ))}
              {step.collaborators?.map((id) => {
                const other = records.get(sessionKey(row.project.path, id === 'this' ? coordinator : id));
                return other && !other.meta.remoteHostDeviceId && other.key !== row.key ? (
                  <button key={id} onClick={() => select(other.key)}>
                    Collaborator · {other.meta.title}
                  </button>
                ) : null;
              })}
              {step.evidence && <p>{step.evidence}</p>}
              {step.steps?.map((sub, i) => (
                <div key={i}>
                  {sub.done ? 'Done' : 'Open'} · {sub.title}
                </div>
              ))}
            </li>
          );
        })}
      </ol>
      {doc.findings
        .flatMap((block) => block.items)
        .filter(isUnresolvedFinding)
        .map((finding, i) => (
          <p key={i}>
            Finding {finding.step && 'on step ' + finding.step} · {finding.text}
          </p>
        ))}
    </section>
  );
}

export function CommandCenterInspector({
  taskKey,
  row,
  refresh,
  records,
  select,
  close,
  back,
}: Selection & {
  taskKey?: string;
  refresh: () => void;
  close: () => void;
  back?: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { open, opening, failed } = useOpenBoardSession(close);
  // Close before React removes the dialog so Chromium restores the invoking card's focus.
  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);
  useEffect(() => {
    dialog.current!.scrollTop = 0;
    dialog.current!.querySelector('h2')?.focus();
  }, [row.key, taskKey]);
  const { meta, project } = row;
  const launcher = row.launcherKey && records.get(row.launcherKey);
  const children = Array.from(records.values()).filter((s) => s.launcherKey === row.key);
  const focus = row.tasks.find((task) => task.key === taskKey);
  const detail = (task: BoardSession['tasks'][number]) => (
    <section className="cc-plan" key={task.key}>
      <h3>
        {task.title} · {task.state}
      </h3>
      {task.key === taskKey && (
        <>
          <small>
            {task.sheetTitle} · Step {task.step.id} · {task.stage ?? 'Queue'} · Accepted at {task.acceptedAt}
          </small>
          <CommandCenterAssignments
            key={JSON.stringify([row.key, task.key])}
            row={row}
            task={task}
            records={records}
            select={select}
            refresh={refresh}
          />
          {task.step.evidence && <p>{task.step.evidence}</p>}
          {task.step.files?.map((file, i) => (
            <div key={i}>
              <code>{file}</code>
            </div>
          ))}
          {task.step.steps?.map((sub, i) => (
            <div key={i}>
              {sub.done ? '✓' : '○'} {sub.title}
            </div>
          ))}
          {task.issues.map((issue, i) => (
            <p key={i} className="cc-warning">
              {issue}
            </p>
          ))}
        </>
      )}
      {!taskKey && <button onClick={() => select(row.key, task.key)}>Inspect task</button>}
      {task.waiting.length > 0 ? (
        <p>Waiting for {task.waiting.join(', ')}</p>
      ) : (
        task.prerequisites.length > 0 &&
        task.state !== 'Blocked' &&
        task.prerequisites.every((link) => link.state === 'Accepted') && <p>Prerequisites met</p>
      )}
      {(
        [
          ['Prerequisite', task.prerequisites],
          ['Required by', task.dependents],
        ] as const
      ).map(([label, links]) =>
        links.map((link) => {
          const text = label + ' · ' + link.title + ' · ' + link.state;
          return link.ownerKey === row.key && !taskKey ? (
            <p key={label + link.key}>{text}</p>
          ) : (
            <button key={label + link.key} onClick={() => select(link.ownerKey, link.key)}>
              {text}
            </button>
          );
        }),
      )}
    </section>
  );
  return (
    <dialog
      ref={dialog}
      className="cc-inspector"
      aria-labelledby="cc-session-title"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <div className="cc-line">
        {back && <button onClick={back}>Back</button>}
        <span>
          {project.name} / <span>{row.stream?.title || 'Independent sessions'}</span>
        </span>
        <button onClick={close}>Close</button>
      </div>
      <h2 id="cc-session-title" tabIndex={-1}>
        {meta.title}
      </h2>
      <p>
        {row.activity} · {meta.provider} {meta.model} · Updated {new Date(meta.updatedAt).toLocaleString()}
      </p>
      {meta.phase && <p>Phase · {meta.phase}</p>}
      {!meta.remoteHostDeviceId && (!taskKey || focus) && (
        <CommandCenterHandoff
          key={JSON.stringify([row.key, taskKey])}
          row={row}
          task={focus}
          records={records}
          select={select}
          refresh={refresh}
        />
      )}
      {taskKey && (focus ? detail(focus) : <p role="status">The selected task is no longer in this session.</p>)}
      <UsageLine rows={[row]} />
      {meta.requests?.length ? (
        <section className="cc-inspector-requests">
          <h3>Pending requests · {meta.requests.length}</h3>
          {meta.requests.map((request, index) => (
            <RequestCard
              key={request.key}
              row={row}
              request={request}
              position={index + 1}
              opening={opening}
              review={() => open(row, request)}
            />
          ))}
        </section>
      ) : (
        meta.hasPendingInteractivePrompt && (
          <p className="cc-warning">
            This session has a pending request.{' '}
            {!meta.remoteHostDeviceId ? (
              <button className="cc-primary" disabled={opening} onClick={() => open(row, 'latest')}>
                Review latest request
              </button>
            ) : (
              'Open the remote conversation to review and respond.'
            )}
          </p>
        )
      )}
      <button
        className={meta.hasPendingInteractivePrompt && !meta.remoteHostDeviceId ? undefined : 'cc-primary'}
        disabled={opening}
        onClick={() => open(row)}
      >
        {opening ? 'Opening…' : 'Open session'}
      </button>
      {failed === row.key && (
        <p role="alert">Could not open this session. Refresh the board to check availability.</p>
      )}
      <SessionChanges key={'changes-' + row.key} row={row} />
      {meta.controls && !meta.remoteHostDeviceId && (
        <SessionActions key={'controls-' + row.key} row={row} controls={meta.controls} refresh={refresh} />
      )}
      {!taskKey &&
        row.issues.map((issue, i) => (
          <p key={i} className="cc-warning">
            {issue}
          </p>
        ))}
      {!taskKey && row.tasks.map(detail)}
      {launcher && (
        <p>
          Launched by <button onClick={() => select(launcher.key)}>{launcher.meta.title}</button>
        </p>
      )}
      {children.length > 0 && (
        <p>
          Launched{' '}
          {children.map((child) => (
            <button key={child.key} onClick={() => select(child.key)}>
              {child.meta.title}
            </button>
          ))}
        </p>
      )}
      {taskKey ? (
        <button onClick={() => select(row.key)}>View full session plan</button>
      ) : (
        <Plan key={row.key} row={row} records={records} select={select} />
      )}
    </dialog>
  );
}
