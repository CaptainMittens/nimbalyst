import React, { useRef, useState } from 'react';
import { useSetAtom } from 'jotai';
import type { InboxRequest } from '../../../shared/commandCenterRequests';
import { commandCenterRequestAtom } from '../../store/atoms/commandCenterRequest';
import { navigateToNotificationSession } from '../../store/actions/sessionNotificationNavigation';
import { requestLane, type BoardSession } from './commandCenterSessions';

export function useOpenBoardSession(close?: () => void) {
  const jump = useSetAtom(commandCenterRequestAtom);
  const lock = useRef(false);
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState<string>();
  async function open(row: BoardSession, request?: InboxRequest | 'latest') {
    if (lock.current) return;
    lock.current = true;
    setOpening(true);
    setFailed(undefined);
    const target = { workspacePath: row.project.path, sessionId: row.meta.id };
    try {
      const opened = await navigateToNotificationSession({ ...target, sourceLabel: row.meta.title });
      if (!opened) return setFailed(row.key);
      jump(
        request
          ? {
              ...target,
              requestKey: request === 'latest' ? undefined : request.key,
              expiresAt: Date.now() + 30000,
            }
          : null,
      );
      close?.();
    } catch {
      setFailed(row.key);
    } finally {
      lock.current = false;
      setOpening(false);
    }
  }
  return { open, opening, failed };
}

interface RequestActions {
  row: BoardSession;
  request: InboxRequest;
  position: number;
  opening: boolean;
  review: () => void;
  inspect?: () => void;
}

export function RequestCard({ row, request, position, opening, review, inspect }: RequestActions) {
  const when = request.createdAt ? new Date(request.createdAt) : null;
  return (
    <article className="cc-request" aria-label={request.kind + ' ' + position + ' · ' + row.meta.title}>
      <div className="cc-line">
        <span className="cc-state">
          {request.kind} · {position}
        </span>
        {when && <time dateTime={when.toISOString()}>{when.toLocaleString()}</time>}
      </div>
      <strong>{request.summary}</strong>
      {inspect && (
        <small>
          {row.project.name} / {row.meta.title} · {row.meta.provider}
        </small>
      )}
      <div className="cc-line">
        <button
          className="cc-primary"
          disabled={opening}
          onClick={review}
          aria-label={'Review ' + request.kind.toLowerCase() + ' ' + position + ' · ' + row.meta.title}
        >
          Review request
        </button>
        {inspect && (
          <button disabled={opening} onClick={inspect}>
            Inspect session
          </button>
        )}
      </div>
    </article>
  );
}

export function CommandCenterInbox({ rows, select }: { rows: BoardSession[]; select: (key: string) => void }) {
  const { open, opening, failed } = useOpenBoardSession();
  const requests = rows.flatMap((row) =>
    (row.meta.requests ?? []).map((request, i) => ({ row, request, position: i + 1 })),
  );
  const unknown = rows.filter((row) => row.meta.hasPendingInteractivePrompt && !row.meta.requests?.length);
  const blocked = rows.filter((row) => row.issues.length);
  return (
    <div className="cc-inbox">
      {!rows.length && <p>No open requests or blocked work in this view.</p>}
      {requests.length > 0 && <p>Review opens the original card. You decide in the conversation.</p>}
      {rows.length > 0 && (
        <div className="cc-requests">
          <section aria-label="Blockers">
            <h3>
              Blockers <span>{blocked.length}</span>
            </h3>
            {!blocked.length && <small>No open blockers</small>}
            {blocked.map((row) => (
              <button key={row.key} className="cc-card" data-state="Blocked" onClick={() => select(row.key)}>
                <strong>{row.meta.title}</strong>
                {row.issues.map((issue, i) => (
                  <span key={i} className="cc-warning">
                    {issue}
                  </span>
                ))}
                <small>
                  {row.project.name} · {row.meta.provider}
                </small>
              </button>
            ))}
          </section>
          {(['Approvals', 'Questions'] as const).map((lane) => {
            const items = requests.filter(({ request }) => requestLane(request.kind) === lane);
            return (
              <section key={lane} aria-label={lane}>
                <h3>
                  {lane} <span>{items.length}</span>
                </h3>
                {!items.length && <small>No open {lane.toLowerCase()}</small>}
                {items.map(({ row, request, position }) => (
                  <RequestCard
                    key={JSON.stringify([row.key, request.key])}
                    row={row}
                    request={request}
                    position={position}
                    opening={opening}
                    review={() => open(row, request)}
                    inspect={() => select(row.key)}
                  />
                ))}
              </section>
            );
          })}
        </div>
      )}
      {failed && rows.some((row) => row.key === failed) && (
        <p role="alert">Could not open this request. Refresh the board and try again.</p>
      )}
      {unknown.length > 0 && (
        <>
          <h3>Pending sessions · {unknown.length}</h3>
          <p>Individual request details are unavailable. Open the session to check.</p>
          <div className="cc-grid">
            {unknown.map((row) => (
              <button key={row.key} className="cc-card" data-state="Needs me" onClick={() => select(row.key)}>
                <strong>{row.meta.title}</strong>
                <small>
                  {row.project.name} · {row.meta.provider}
                </small>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
