/**
 * Turns a harness into the boxes and arrows of the canvas.
 *
 * Every phase is a box, every role is a box, and one more box holds the rules that
 * belong to no single phase or role. Every gate is an arrow from one phase to the
 * next. This module has no screen code, so a test can call it with plain data.
 */
import type { Harness, Rule } from '../schema';

/**
 * One box on the canvas.
 *
 * Fields:
 *     id::string
 *         The name of the box, unique on the canvas: `phase:<name>`, `role:<name>`
 *         or `global-rules`.
 *     kind::'phase' | 'role' | 'global'
 *         Which kind of box this is. The layout uses it to pick the row.
 *     label::string
 *         The text shown on the box, for example the phase name.
 *     ruleIds::string[]
 *         The ids of the rules that sit on this box, in the order of the file.
 */
export interface GraphNode {
  id: string;
  kind: 'phase' | 'role' | 'global';
  label: string;
  ruleIds: string[];
}

/**
 * One arrow on the canvas, drawn for one gate.
 *
 * Fields:
 *     id::string
 *         The name of the arrow, unique on the canvas: `gate:<from>-><to>`. When a
 *         later gate joins the same two phases, `-2`, `-3` and so on follow.
 *     source::string
 *         The id of the box where the arrow starts.
 *     target::string
 *         The id of the box where the arrow ends.
 *     label::string
 *         The text on the arrow: what the gate needs.
 */
export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  label: string;
}

/**
 * All the boxes and arrows of one harness.
 *
 * Fields:
 *     nodes::GraphNode[]
 *         The boxes: each phase in order, each role, then the global box last.
 *     edges::GraphEdge[]
 *         The arrows: one for each gate, in the order of the file.
 */
export interface HarnessGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

/**
 * The id of the one box that holds the rules that belong to no single phase or role.
 * Every graph has this box, even when the harness has no rules.
 */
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
  // Two gates can join the same two phases. The first keeps the plain id. A repeat
  // gets `-2`, `-3` and so on, so no two arrows share an id.
  const usedEdgeIds = new Set<string>();
  const edges = (harness.gates ?? []).map((gate): GraphEdge => {
    const wanted = `gate:${gate.from}->${gate.to}`;
    let id = wanted;
    for (let n = 2; usedEdgeIds.has(id); n++) id = `${wanted}-${n}`;
    usedEdgeIds.add(id);
    return { id, source: `phase:${gate.from}`, target: `phase:${gate.to}`, label: gate.needs };
  });
  return { nodes, edges };
}
