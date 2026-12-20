import React, { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
// Already shipped with Mermaid. Keep labels in React buttons, with Dagre responsible
// for positioning nodes and routing edges even when a session has several parents.
import { Graph } from 'dagre-d3-es/src/graphlib/graph.js';
import { components } from 'dagre-d3-es/src/graphlib/alg/components.js';
import { layout } from 'dagre-d3-es/src/dagre/layout.js';
import { Card, type CardProps } from './CommandCenterCards';
import type { BoardSession, TaskLink } from './commandCenterSessions';

type Props = {
  visible: BoardSession[];
  records: Map<string, BoardSession>;
  representatives: Map<string, BoardSession>;
  select: CardProps['select'];
};
type Point = { x: number; y: number };
type Edge = { from: BoardSession; to: BoardSession; before?: TaskLink; after?: TaskLink };
type Routing = { points?: Point[] };
const height = 108;

function relationships({ visible, records, representatives }: Props) {
  const matches = new Set(visible.map((row) => row.key));
  const edges = new Map<string, Edge[]>();
  const graph = new Graph();
  const connect = (edge: Edge) => {
    const { from, to, before } = edge;
    if (!matches.has(from.key) && !matches.has(to.key)) return;
    const outgoing = edges.get(from.key) ?? [];
    outgoing.push(edge);
    edges.set(from.key, outgoing);
    const kind = before ? 'required' : 'launch';
    graph.setEdge(from.key, to.key, kind);
  };
  for (const to of records.values()) {
    const launcher = to.launcherKey && records.get(to.launcherKey);
    if (launcher) connect({ from: launcher, to });
    for (const after of to.tasks) {
      if ((representatives.get(after.key)?.key ?? after.ownerKey) !== to.key) continue;
      for (const before of after.prerequisites) {
        const from = representatives.get(before.key) ?? records.get(before.ownerKey);
        if (from) connect({ from, to, before, after });
      }
    }
  }
  const groups = components(graph)
    .map((keys) => ({
      rows: keys.map((key) => records.get(key)!),
      links: keys.flatMap((key) => edges.get(key) ?? []),
    }))
    .sort((a, b) => b.rows.length - a.rows.length || a.rows[0].project.name.localeCompare(b.rows[0].project.name));
  return { matches, groups, independent: visible.filter((row) => !graph.hasNode(row.key)) };
}

function Diagram({
  rows,
  links,
  matches,
  select,
}: {
  rows: BoardSession[];
  links: Edge[];
  matches: Set<string>;
  select: Props['select'];
}) {
  const id = useId().replace(/:/g, '');
  const ref = useRef<HTMLDivElement>(null);
  const [space, setSpace] = useState(1050);
  const vertical = space < 815;
  // Leave room for a two-way fork in narrow panes. Larger graphs scroll inside the diagram.
  const width = vertical
    ? Math.max(102, Math.min(218, Math.floor((space - 46) / 2)))
    : Math.min(320, Math.floor((space - 152) / 3));
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setSpace(Math.floor(entry.contentRect.width)));
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, []);
  // Layout changes only when the topology or orientation changes. Live usage and
  // status updates must not move cards or rebuild the router.
  const topology = JSON.stringify(
    links
      .filter((e) => e.from.key !== e.to.key)
      .map((e) => [e.from.key, e.to.key, e.before ? 'required' : 'launch'])
      .sort(),
  );
  const keys = JSON.stringify(rows.map((r) => r.key).sort());
  const graph = useMemo(() => {
    const g = new Graph<
      {
        width?: number;
        height?: number;
        rankdir: string;
        nodesep: number;
        ranksep: number;
        marginx: number;
        marginy: number;
      },
      { width: number; height: number; x?: number; y?: number },
      Routing
    >({ multigraph: true });
    g.setGraph({
      rankdir: vertical ? 'TB' : 'LR',
      nodesep: 18,
      ranksep: vertical ? 45 : 62,
      marginx: 14,
      marginy: 16,
    });
    for (const key of JSON.parse(keys) as string[]) g.setNode(key, { width, height });
    for (const [from, to, kind] of JSON.parse(topology) as string[][]) g.setEdge(from, to, {}, kind);
    layout(g, {});
    return g;
  }, [keys, topology, vertical, width]);
  const size = graph.graph()!;
  const name =
    rows[0].project.name +
    ' / ' +
    Array.from(new Set(rows.map((r) => r.stream?.title || 'Independent sessions'))).join(' + ');
  return (
    <section className="cc-diagram" aria-label={name} data-compact={width < 170}>
      <header className="cc-between">
        <h3>{name}</h3>
        <small>
          {rows.length} {rows.length === 1 ? 'session' : 'sessions'}
        </small>
      </header>
      <div ref={ref} className="cc-graph-scroll" tabIndex={0} role="region" aria-label="Connected sessions">
        <div className="cc-graph" style={{ width: size.width, height: size.height }}>
          <svg aria-hidden="true" width={size.width} height={size.height}>
            <defs>
              {['required', 'launch'].map((kind) => (
                <marker
                  key={kind}
                  id={id + kind}
                  className={'cc-' + kind}
                  markerWidth="7"
                  markerHeight="7"
                  refX="6"
                  refY="3.5"
                  orient="auto"
                >
                  <path d="M0 0L7 3.5L0 7Z" fill="currentColor" />
                </marker>
              ))}
            </defs>
            {graph.edges().map((edge) => (
              <polyline
                key={JSON.stringify(edge)}
                className={'cc-' + edge.name}
                stroke="currentColor"
                fill="none"
                strokeWidth="2"
                strokeDasharray={edge.name === 'launch' ? '6 4' : undefined}
                markerEnd={'url(#' + id + edge.name + ')'}
                points={graph
                  .edge(edge)
                  ?.points?.map((p) => p.x + ',' + p.y)
                  .join(' ')}
              />
            ))}
          </svg>
          {rows.map((row) => {
            const node = graph.node(row.key)!;
            return (
              <div
                key={row.key}
                style={{
                  position: 'absolute',
                  left: node.x! - width / 2,
                  top: node.y! - height / 2,
                  width,
                  height,
                }}
              >
                <Card row={row} variant="map" context={!matches.has(row.key)} select={select} />
              </div>
            );
          })}
        </div>
      </div>
      <details className="cc-link-list">
        <summary>Connections · {links.length}</summary>
        {links.map(({ from, to, before, after }, index) => (
          <div key={index} className="cc-line">
            {before ? (
              <button onClick={() => select(from.key, before.key)}>{before.title}</button>
            ) : (
              <span>{from.meta.title}</span>
            )}
            <small>{before ? 'Required before' : 'Launched'}</small>
            {after ? (
              <button onClick={() => select(to.key, after.key)}>{after.title}</button>
            ) : (
              <span>{to.meta.title}</span>
            )}
            {from === to && <small>Within this session</small>}
          </div>
        ))}
      </details>
    </section>
  );
}

export function CommandCenterMap(props: Props) {
  const { matches, groups, independent } = relationships(props);
  return (
    <section className="cc-map">
      <header className="cc-line">
        <h2>Session Map</h2>
        <span className="cc-launch">Session launch</span>
        <span className="cc-required">Task prerequisite</span>
      </header>
      <p>
        Follow the arrows between sessions. Open Connections for individual tasks. Dimmed sessions provide context
        and are excluded from totals.
      </p>
      {groups.map((group) => (
        <Diagram key={group.rows.map((r) => r.key).sort()[0]} {...group} matches={matches} select={props.select} />
      ))}
      {independent.length > 0 && (
        <>
          <h3>No recorded connections</h3>
          <div className="cc-grid">
            {independent.map((row) => (
              <Card key={row.key} row={row} select={props.select} />
            ))}
          </div>
        </>
      )}
    </section>
  );
}
