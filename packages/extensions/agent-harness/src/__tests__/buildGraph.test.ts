// @vitest-environment node
/**
 * Tests for the canvas graph: which nodes and edges a harness gives, which rules
 * sit on which node, and where the layout puts the nodes.
 */
import { describe, expect, it } from 'vitest';
import { buildGraph } from '../canvas/buildGraph';
import { layoutGraph } from '../canvas/layout';
import { parseHarness } from '../schema';
import { TEMPLATES } from '../templates';

/** The lead-and-children template, read into a typed harness. */
const LEAD = parseHarness(TEMPLATES.find((t) => t.name === 'lead-and-children')!.text).harness!;

/**
 * Reads harness text that a test writes inline, and fails the test when the text is not valid.
 *
 * Args:
 *     text::string
 *         The full text of a small `.harness` file.
 *
 * Returns:
 *     Harness
 *         The typed harness.
 */
function inline(text: string) {
  const result = parseHarness(text);
  expect(result.errors).toEqual([]);
  return result.harness!;
}

/** Two phases, two roles, and three rules that each name a different kind of key. */
const SMALL = `harness: small
version: 1
roles:
  lead: {}
  scout: {}
phases:
  - plan
  - build
rules:
  - id: both-phases
    when: before-tool
    if:
      tool: Edit
      phase:
        - plan
        - build
    then: deny
    reason: x
    strength: wall
  - id: both-roles
    when: before-tool
    if:
      tool: Bash
      role:
        - lead
        - scout
    then: deny
    reason: x
    strength: wall
  - id: nothing-named
    when: before-tool
    if:
      tool: Bash
    then: deny
    reason: x
    strength: wall
`;

/** Checks the nodes and edges that are built from a harness file. */
describe('buildGraph', () => {
  /**
   * Counts the nodes and edges of the lead-and-children template and checks the gate edges.
   * Covers success criterion 8.
   */
  it('lead-and-children gives 5 phase nodes, 5 role nodes, 1 global node and 2 edges', () => {
    const graph = buildGraph(LEAD);
    expect(graph.nodes.filter((n) => n.id.startsWith('phase:')).map((n) => n.id)).toEqual([
      'phase:design',
      'phase:plan',
      'phase:build',
      'phase:verify',
      'phase:ship',
    ]);
    expect(graph.nodes.filter((n) => n.id.startsWith('role:')).map((n) => n.id)).toEqual([
      'role:lead',
      'role:scout',
      'role:builder',
      'role:reviewer',
      'role:ship',
    ]);
    expect(graph.nodes.filter((n) => n.id === 'global-rules')).toHaveLength(1);
    expect(graph.nodes).toHaveLength(11);
    expect(graph.edges).toEqual([
      { id: 'gate:plan->build', source: 'phase:plan', target: 'phase:build', label: 'plan-approved' },
      { id: 'gate:verify->ship', source: 'phase:verify', target: 'phase:ship', label: 'tests-green' },
    ]);
  });

  /** Checks that `phase_before: build` puts the rule on the build phase and nowhere else. */
  it('phase:build holds plan-before-edit', () => {
    const graph = buildGraph(LEAD);
    expect(graph.nodes.find((n) => n.id === 'phase:build')!.ruleIds).toEqual(['plan-before-edit']);
    expect(graph.nodes.filter((n) => n.ruleIds.includes('plan-before-edit'))).toHaveLength(1);
  });

  /** Checks that a `role_not` rule and a rule for a moment other than `before-tool` sit on the global node. */
  it('global-rules holds only-opus-git and no-wait-for-next', () => {
    const global = buildGraph(LEAD).nodes.find((n) => n.id === 'global-rules')!;
    expect(global.ruleIds).toContain('only-opus-git');
    expect(global.ruleIds).toContain('no-wait-for-next');
  });

  /** Checks that a rule with a `phase` list sits on each named phase, and a rule that names nothing sits on the global node. */
  it('a rule with a phase key attaches to each named phase', () => {
    const graph = buildGraph(inline(SMALL));
    expect(graph.nodes.find((n) => n.id === 'phase:plan')!.ruleIds).toEqual(['both-phases']);
    expect(graph.nodes.find((n) => n.id === 'phase:build')!.ruleIds).toEqual(['both-phases']);
    expect(graph.nodes.find((n) => n.id === 'global-rules')!.ruleIds).toEqual(['nothing-named']);
  });

  /** Checks that a rule with a `role` list sits on each named role. */
  it('a rule with a role key attaches to each named role', () => {
    const graph = buildGraph(inline(SMALL));
    expect(graph.nodes.find((n) => n.id === 'role:lead')!.ruleIds).toEqual(['both-roles']);
    expect(graph.nodes.find((n) => n.id === 'role:scout')!.ruleIds).toEqual(['both-roles']);
  });

  /** Checks that a rule with both a `phase` key and a `role` key sits on the phase box and on the role box. */
  it('a rule with both phase and role lands on both nodes', () => {
    const graph = buildGraph(
      inline(`harness: mixed
version: 1
roles:
  lead: {}
phases:
  - plan
rules:
  - id: phase-and-role
    when: before-tool
    if:
      tool: Edit
      phase: plan
      role:
        - lead
    then: deny
    reason: x
    strength: wall
`),
    );
    expect(graph.nodes.find((n) => n.id === 'phase:plan')!.ruleIds).toEqual(['phase-and-role']);
    expect(graph.nodes.find((n) => n.id === 'role:lead')!.ruleIds).toEqual(['phase-and-role']);
    expect(graph.nodes.find((n) => n.id === 'global-rules')!.ruleIds).toEqual([]);
  });

  /** Checks that a `phase` written as one string, not a list, sits on that one phase. */
  it('a phase given as a single string attaches to that phase', () => {
    const graph = buildGraph(
      inline(`harness: single
version: 1
phases:
  - plan
  - build
rules:
  - id: one-phase
    when: before-tool
    if:
      tool: Edit
      phase: build
    then: deny
    reason: x
    strength: wall
`),
    );
    expect(graph.nodes.find((n) => n.id === 'phase:build')!.ruleIds).toEqual(['one-phase']);
    expect(graph.nodes.find((n) => n.id === 'phase:plan')!.ruleIds).toEqual([]);
  });

  /** Checks that a harness with nothing in it still gives the one global box and no arrows. */
  it('an empty harness gives only the global-rules node and no edges', () => {
    const graph = buildGraph(inline('harness: empty\nversion: 1\n'));
    expect(graph.nodes.map((n) => n.id)).toEqual(['global-rules']);
    expect(graph.edges).toEqual([]);
  });

  /** Checks that two gates between the same two phases get different arrow ids: the first keeps the plain id, the repeat gets `-2`. */
  it('two gates with the same from and to get different edge ids', () => {
    const graph = buildGraph(
      inline(`harness: twice
version: 1
phases:
  - plan
  - build
gates:
  - from: plan
    to: build
    needs: plan-approved
  - from: plan
    to: build
    needs: tests-green
`),
    );
    expect(graph.edges.map((e) => e.id)).toEqual(['gate:plan->build', 'gate:plan->build-2']);
  });
});

/** Checks the screen positions that the layout gives to the graph nodes. */
describe('layoutGraph', () => {
  /** Checks the rows: all phases share one height, all roles share another, and the global node has a spot of its own. */
  it('layoutGraph puts phases in one row, roles in a second row and global-rules apart', async () => {
    const graph = buildGraph(LEAD);
    const positions = await layoutGraph(graph);
    /**
     * Collects the `y` position of every box whose id starts with a given prefix.
     *
     * Args:
     *     prefix::string
     *         The start of the box ids to keep, for example `phase:`.
     *
     * Returns:
     *     number[]
     *         The `y` of each matching box, in graph order.
     */
    const ys = (prefix: string) => graph.nodes.filter((n) => n.id.startsWith(prefix)).map((n) => positions[n.id].y);
    const phaseYs = new Set(ys('phase:'));
    const roleYs = new Set(ys('role:'));
    expect(phaseYs.size).toBe(1);
    expect(roleYs.size).toBe(1);
    expect([...phaseYs][0]).not.toBe([...roleYs][0]);
    // The phase row is above the role row: a smaller `y` is higher on the screen.
    expect([...phaseYs][0]).toBeLessThan([...roleYs][0]);
    const spots = graph.nodes.map((n) => `${positions[n.id].x},${positions[n.id].y}`);
    expect(new Set(spots).size).toBe(graph.nodes.length);
    expect(positions['global-rules']).toBeDefined();
    expect([...phaseYs][0]).not.toBe(positions['global-rules'].y);
    expect([...roleYs][0]).not.toBe(positions['global-rules'].y);
  });
});
