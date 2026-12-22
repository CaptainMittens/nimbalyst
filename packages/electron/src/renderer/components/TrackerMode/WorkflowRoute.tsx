import React, { useRef } from 'react';
import { workflowNodes, type WorkflowLayout } from '../../../shared/visualWorkflow';
import type { HandoffWatch } from '../../../shared/commandCenterHandoff';
import { sessionKey, type BoardSession } from './commandCenterSessions';
import './WorkflowRoute.css';

export interface WorkflowCard {
  title: string;
  session: string;
  status: string;
  automatic: boolean;
  disabled?: boolean;
}
interface Props {
  layout: WorkflowLayout;
  cards: Map<string, WorkflowCard>;
  selected?: string;
  choose: (id: string) => void;
  swap?: (from: string, to: string) => void;
  live?: boolean;
}

// All lanes have equal width. Percentage coordinates keep connectors attached
// when text wraps, an inspector opens or the window changes size.
function Junction({ stage, join = false }: { stage: WorkflowLayout[number]; join?: boolean }) {
  return (
    <svg className="wf-junction" aria-hidden="true" viewBox="0 0 100 32" preserveAspectRatio="none">
      {stage.map(({ independent }, i) => {
        if (join && independent) return null;
        const x = (100 * (i + 0.5)) / stage.length;
        return (
          <path
            key={i}
            d={join ? 'M' + x + ' 0 V16 H50 V32' : 'M50 0 V16 H' + x + ' V32'}
            fill="none"
            vectorEffect="non-scaling-stroke"
            strokeWidth="2"
            stroke={independent ? 'var(--side)' : 'var(--path)'}
            strokeDasharray={independent ? '5 3' : undefined}
          />
        );
      })}
    </svg>
  );
}
export function WorkflowRoute({ layout, cards, selected, choose, swap, live }: Props) {
  const drag = useRef<string | null>(null);
  const route = useRef<HTMLDivElement>(null);
  const [columns, setColumns] = React.useState(1);
  React.useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    // Measure the route beside its inspector. Each split can have a different lane count.
    const observer = new ResizeObserver(([{ contentRect }]) => {
      const capacity = Math.floor(contentRect.width / 166);
      setColumns(capacity < 3 ? 1 : capacity);
    });
    observer.observe(route.current!);
    return () => observer.disconnect();
  }, []);
  const nodes = workflowNodes(layout);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const required = nodes.filter((n) => !n.independent);
  const accepted = (id: string) => cards.get(id)?.status === 'Accepted';
  return (
    <section className="wf-map" aria-label={live ? 'Workflow progress' : 'Workflow draft'}>
      <div className="wf-title">
        <strong>{live ? 'Workflow progress' : 'Task sequence'}</strong>
        <small>
          {required.filter((n) => accepted(n.id)).length} of {required.length} required tasks accepted
        </small>
      </div>
      <div className="wf-key">
        <span>Required · rejoins</span>
        <span>Break-off · no wait</span>
      </div>
      <div className="wf-scroll" tabIndex={0} role="region" aria-label="Connected steps">
        <div ref={route}>
          {layout.map((stage, i) => {
            const parallel = stage.length > 1;
            const stacked = stage.length > columns;
            const prior = layout[i - 1];
            const incoming = prior?.filter((l) => !l.independent);
            return (
              <React.Fragment key={i}>
                {prior && (
                  <>
                    {prior.length > 1 && (
                      <>
                        {prior.length <= columns && <Junction stage={prior} join />}
                        <div className="wf-link">
                          Join · {incoming.filter((l) => accepted(l.tasks[l.tasks.length - 1])).length} of{' '}
                          {incoming.length} required paths ready
                        </div>
                      </>
                    )}
                    <div className="wf-link" data-gate={!parallel && !cards.get(stage[0].tasks[0])?.automatic}>
                      {parallel
                        ? 'Split · ' + stage.length + ' paths'
                        : cards.get(stage[0].tasks[0])?.automatic
                        ? 'Automatic handoff'
                        : 'Approval required'}
                    </div>
                    {parallel && !stacked && <Junction stage={stage} />}
                  </>
                )}
                <div className="wf-stage" data-stacked={stacked}>
                  {stage.map(({ tasks, independent }, l) => (
                    <div className="wf-lane" key={l} data-side={independent}>
                      {parallel && <span className="wf-kind">{independent ? 'Break-off' : 'Required'}</span>}
                      {tasks.map((id, k) => {
                        const n = byId.get(id)!;
                        const card = cards.get(id)!;
                        const movable = !!swap && i > 0;
                        return (
                          <React.Fragment key={id}>
                            {k > 0 && (
                              <div className="wf-link" data-gate={!card.automatic}>
                                {card.automatic ? 'Automatic' : 'Approval required'}
                              </div>
                            )}
                            <button
                              type="button"
                              className="wf-card"
                              data-state={card.status}
                              aria-current={id === selected ? 'step' : undefined}
                              onClick={() => choose(id)}
                              disabled={card.disabled}
                              draggable={movable}
                              onDragStart={(e) => {
                                drag.current = id;
                                e.dataTransfer.effectAllowed = 'move';
                                e.dataTransfer.setData('text/plain', id);
                              }}
                              onDragEnd={() => (drag.current = null)}
                              onDragOver={(e) => {
                                if (movable && drag.current) e.preventDefault();
                              }}
                              onDrop={(e) => {
                                if (movable && drag.current) {
                                  e.preventDefault();
                                  swap?.(drag.current, id);
                                  drag.current = null;
                                }
                              }}
                            >
                              <b>{n.label}</b>
                              <span>
                                <strong>{card.title}</strong>
                                <small>{card.session}</small>
                              </span>
                              <em>{card.status}</em>
                            </button>
                          </React.Fragment>
                        );
                      })}
                      {independent ? (
                        <small className="wf-end">Ends independently</small>
                      ) : parallel && i < layout.length - 1 ? (
                        <span className="wf-tail" />
                      ) : null}
                    </div>
                  ))}
                </div>
              </React.Fragment>
            );
          })}
        </div>
      </div>
    </section>
  );
}

export function LiveWorkflow({
  item,
  records,
  inspect,
}: {
  item: HandoffWatch;
  records: Map<string, BoardSession>;
  inspect: (key: string, taskKey?: string) => void;
}) {
  const layout = item.layout ?? [
    ...item.steps.map((_, i) => [{ independent: false, tasks: [String(i)] }]),
    [{ independent: false, tasks: [String(item.steps.length)] }],
  ];
  const nodes = workflowNodes(layout);
  const cards = new Map<string, WorkflowCard>();
  const links = new Map<string, () => void>();
  nodes.forEach(({ id }, i) => {
    const step = item.steps[Math.max(0, i - 1)];
    const source = item.layout ? i === 0 : i < item.steps.length;
    const sender = source ? item.steps[i] : step;
    const row = records.get(sessionKey(item.workspacePath, source ? sender.sourceId : sender.destinationId));
    const task = row?.tasks.find(
      (t) =>
        t.coordinatorSessionId === sender.coordinatorSessionId &&
        t.step.id === (item.layout ? id : sender.stepId) &&
        (source || item.layout),
    );
    if (row) links.set(id, () => inspect(row.key, task?.key));
    const position = (item.position ?? 1) - 1;
    const status = item.layout
      ? item.acceptedIds?.includes(id)
        ? 'Accepted'
        : item.queuedIds?.includes(id)
        ? 'Queued'
        : item.state === 'stopped'
        ? 'Stopped'
        : item.readyIds?.includes(id)
        ? 'Needs approval'
        : i === 0
        ? 'Awaiting acceptance'
        : 'Waiting'
      : i < position
      ? 'Accepted'
      : i > position
      ? item.state === 'queued'
        ? 'Queued'
        : item.state === 'stopped'
        ? 'Not sent'
        : 'Waiting'
      : item.state === 'ready'
      ? 'Needs approval'
      : item.state === 'queued'
      ? 'Accepted'
      : item.state;
    cards.set(id, {
      title: item.titles?.[i] ?? task?.title ?? (source ? sender.task : 'Final destination'),
      session: source ? sender.source : sender.destination,
      status,
      automatic: step.automatic,
      disabled: !row,
    });
  });
  return <WorkflowRoute live layout={layout} cards={cards} choose={(id) => links.get(id)?.()} />;
}
