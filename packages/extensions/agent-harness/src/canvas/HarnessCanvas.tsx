/**
 * Draws a harness as a flow canvas.
 *
 * The boxes are phases, roles and the global rules box. The arrows are gates.
 * The drawing goes through `@xyflow/react` (React Flow). The positions come from
 * `layoutGraph`, which runs elkjs. The box named by `selectedNodeId` shows with a
 * strong border, and a click on a box tells the parent which box it was.
 */
import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties, JSX } from 'react';
import { Background, Controls, Position, ReactFlow } from '@xyflow/react';
import type { Edge, Node } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { HarnessGraph } from './buildGraph';
import { layoutGraph, NODE_HEIGHT, NODE_WIDTH } from './layout';

/** What the canvas needs from its parent. */
export interface HarnessCanvasProps {
  /** The boxes and arrows to draw, from `buildGraph`. */
  graph: HarnessGraph;
  /** The id of the box that shows as chosen, or null when no box is chosen. */
  selectedNodeId: string | null;
  /** Called with the id of a box when the user clicks it. */
  onSelect: (nodeId: string) => void;
}

/**
 * Makes the look of one box. A chosen box gets a thick border in the main colour.
 *
 * Args:
 *     selected::boolean
 *         True when this box is the chosen one.
 *
 * Returns:
 *     CSSProperties
 *         The inline style for the box.
 */
function boxStyle(selected: boolean): CSSProperties {
  return {
    width: NODE_WIDTH,
    height: NODE_HEIGHT,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    textAlign: 'center',
    whiteSpace: 'pre-line',
    color: 'var(--nim-text)',
    background: 'var(--nim-bg-secondary)',
    border: selected ? '3px solid var(--nim-primary)' : '1px solid var(--nim-border)',
    borderRadius: 8,
    cursor: 'pointer',
  };
}

/**
 * Shows a graph with React Flow. While elk works out the positions, the canvas shows
 * a short waiting line. If the layout fails, it shows the error text and nothing else.
 * The layout runs again only when the box ids or the arrow ids change, so an edit to
 * a rule does not move the boxes.
 *
 * Args:
 *     props::HarnessCanvasProps
 *         The graph, the chosen box and the click handler.
 *
 * Returns:
 *     JSX.Element
 *         The canvas.
 */
export function HarnessCanvas({ graph, selectedNodeId, onSelect }: HarnessCanvasProps): JSX.Element {
  const [positions, setPositions] = useState<Record<string, { x: number; y: number }> | null>(null);
  const [error, setError] = useState<string | null>(null);

  // The layout depends only on which boxes and arrows exist, so the key is their ids.
  const layoutKey = useMemo(
    () => `${graph.nodes.map((node) => node.id).join('\n')}\u0000${graph.edges.map((edge) => edge.id).join('\n')}`,
    [graph],
  );

  useEffect(() => {
    let current = true;
    setError(null);
    layoutGraph(graph).then(
      (result) => {
        if (current) setPositions(result);
      },
      (failure: unknown) => {
        if (current) setError(failure instanceof Error ? failure.message : String(failure));
      },
    );
    return () => {
      current = false;
    };
    // `graph` is left out on purpose: `layoutKey` says when the ids changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutKey]);

  const nodes = useMemo<Node[]>(
    () =>
      positions === null
        ? []
        : graph.nodes
            .filter((node) => positions[node.id] !== undefined)
            .map((node) => ({
              id: node.id,
              position: positions[node.id],
              data: { label: node.ruleIds.length === 0 ? node.label : `${node.label}\n${node.ruleIds.length} rule(s)` },
              style: boxStyle(node.id === selectedNodeId),
              selected: node.id === selectedNodeId,
              // The phases share one row, so arrows run from the right side of one box
              // to the left side of the next.
              ...(node.kind === 'phase' ? { sourcePosition: Position.Right, targetPosition: Position.Left } : {}),
            })),
    [graph, positions, selectedNodeId],
  );

  const edges = useMemo<Edge[]>(
    () => graph.edges.map((edge) => ({ id: edge.id, source: edge.source, target: edge.target, label: edge.label })),
    [graph],
  );

  return (
    <div className="harness-canvas" style={{ width: '100%', height: '100%', minHeight: 240 }}>
      {error !== null && <div className="harness-canvas-error">Could not lay out the canvas: {error}</div>}
      {error === null && positions === null && <div className="harness-canvas-loading">Drawing the canvas...</div>}
      {error === null && positions !== null && (
        <ReactFlow
          nodes={nodes}
          edges={edges}
          fitView
          nodesDraggable={false}
          nodesConnectable={false}
          onNodeClick={(_event, node) => onSelect(node.id)}
        >
          <Background />
          <Controls showInteractive={false} />
        </ReactFlow>
      )}
    </div>
  );
}
