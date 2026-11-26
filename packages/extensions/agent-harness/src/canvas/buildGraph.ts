/**
 * Turns a harness into the boxes and arrows of the canvas.
 *
 * Every phase is a box, every role is a box, and one more box holds the rules that
 * belong to no single phase or role. Every gate is an arrow from one phase to the
 * next. This module has no screen code, so a test can call it with plain data.
 */
import type { Harness, Rule } from '../schema';

/** One box on the canvas. */
export interface GraphNode {
  /** `phase:<name>`, `role:<name>` or `global-rules`. */
  id: string;
  /** Which kind of box this is. */
  kind: 'phase' | 'role' | 'global';
  /** The text shown on the box. */
  label: string;
  /** The ids of the rules that sit on this box, in file order. */
  ruleIds: string[];
}

/** One arrow on the canvas, drawn for a gate. */
export interface GraphEdge {
  /** `gate:<from>-><to>`. */
  id: string;
  /** The id of the box where the arrow starts. */
  source: string;
  /** The id of the box where the arrow ends. */
  target: string;
  /** The text on the arrow: what the gate needs. */
  label: string;
}

/** All the boxes and arrows of one harness. */
export interface HarnessGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

/** The id of the box for rules that belong to no single phase or role. */
const GLOBAL_ID = 'global-rules';

/**
 * Finds the boxes that one rule belongs to. A `phase` key puts the rule on each named
 * phase. A `phase_before` key puts it on that phase. A `role` key puts it on each
 * named role. Any other rule goes to the global box. That covers a `role_not` rule,
 * a rule with no phase or role key, and a rule for a moment other than `before-tool`.
 *
 * This is the project's own logic from the design (section D3). No library does it.
 *
 * Args:
 *     rule::Rule
 *         The rule to place.
 *
 * Returns:
 *     string[]
 *         The ids of the boxes, with no repeats. Never empty.
 */
function nodeIdsForRule(rule: Rule): string[] {
  if (rule.when !== 'before-tool') return [GLOBAL_ID];
  const cond = rule.if;
  const phases = [...(cond.phase === undefined ? [] : [cond.phase].flat()), ...(cond.phase_before ? [cond.phase_before] : [])];
  const ids = [...phases.map((name) => `phase:${name}`), ...(cond.role ?? []).map((name) => `role:${name}`)];
  return ids.length > 0 ? [...new Set(ids)] : [GLOBAL_ID];
}

/**
 * Builds the boxes and arrows for a harness. One box for each phase in order, one for
 * each role, one global box, and one arrow for each gate. The input does not change.
 *
 * Args:
 *     harness::Harness
 *         A harness that has passed the checks of `parseHarness`.
 *
 * Returns:
 *     HarnessGraph
 *         The boxes and arrows. A rule that names a phase or role that does not exist
 *         is ignored, because `parseHarness` already rejects that file.
 */
export function buildGraph(harness: Harness): HarnessGraph {
  const nodes: GraphNode[] = [
    ...(harness.phases ?? []).map((name): GraphNode => ({ id: `phase:${name}`, kind: 'phase', label: name, ruleIds: [] })),
    ...Object.keys(harness.roles ?? {}).map((name): GraphNode => ({ id: `role:${name}`, kind: 'role', label: name, ruleIds: [] })),
    { id: GLOBAL_ID, kind: 'global', label: 'Global rules', ruleIds: [] },
  ];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (const rule of harness.rules ?? []) {
    for (const id of nodeIdsForRule(rule)) byId.get(id)?.ruleIds.push(rule.id);
  }
  const edges = (harness.gates ?? []).map(
    (gate): GraphEdge => ({
      id: `gate:${gate.from}->${gate.to}`,
      source: `phase:${gate.from}`,
      target: `phase:${gate.to}`,
      label: gate.needs,
    }),
  );
  return { nodes, edges };
}
