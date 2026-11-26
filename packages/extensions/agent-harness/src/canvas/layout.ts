/**
 * Works out where each box of the canvas sits.
 *
 * The work goes through elkjs, called the same way as
 * `packages/extensions/datamodellm/src/utils/autoLayout.ts`: build a graph of sizes
 * and options, call `elk.layout`, read back `x` and `y`. The phases form one row,
 * the roles form a second row, and the global box sits below on its own.
 */
import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js';
import type { HarnessGraph } from './buildGraph';

/** The width of every box, in pixels. The canvas draws each box at this size. */
export const NODE_WIDTH = 180;

/** The height of every box, in pixels. The canvas draws each box at this size. */
export const NODE_HEIGHT = 64;

/**
 * The elk engine that works out the positions. One engine serves every layout call,
 * so the canvas does not start a new one each time it draws.
 */
const elk = new ELK();

/**
 * The row number of each kind of box. Row 0 is the top. Elk reads the number as the
 * partition of a box, so phases sit on top, then roles, then the global box.
 */
const ROW_OF_KIND = { phase: 0, role: 1, global: 2 } as const;

/**
 * Gives every box a position on the canvas.
 *
 * Each kind of box goes in its own group, and elk places the groups from top to bottom
 * in the order phases, roles, global. Boxes of one group share a row, in the order of
 * the graph. The arrows do not take part in the layout, so a gate never pulls two
 * phases into different rows.
 *
 * Args:
 *     graph::HarnessGraph
 *         The boxes and arrows from `buildGraph`.
 *
 * Returns:
 *     Promise<Record<string, { x: number; y: number }>>
 *         The top left corner of each box, by box id.
 */
export async function layoutGraph(graph: HarnessGraph): Promise<Record<string, { x: number; y: number }>> {
  const root: ElkNode = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'DOWN',
      'elk.partitioning.activate': 'true',
      'elk.separateConnectedComponents': 'false',
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
      'elk.layered.crossingMinimization.forceNodeModelOrder': 'true',
      'elk.randomSeed': '1',
      'elk.spacing.nodeNode': '60',
      'elk.layered.spacing.nodeNodeBetweenLayers': '90',
      'elk.padding': '[top=40,left=40,bottom=40,right=40]',
    },
    children: graph.nodes.map((node) => ({
      id: node.id,
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
      layoutOptions: { 'elk.partitioning.partition': String(ROW_OF_KIND[node.kind]) },
    })),
    edges: [],
  };
  const result = await elk.layout(root);
  const positions: Record<string, { x: number; y: number }> = {};
  for (const node of graph.nodes) {
    const placed = result.children?.find((child) => child.id === node.id);
    if (placed?.x === undefined || placed.y === undefined) {
      throw new Error(`Layout did not return a position for ${node.id}.`);
    }
    positions[node.id] = { x: placed.x, y: placed.y };
  }
  return positions;
}
