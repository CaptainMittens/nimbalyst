import { z } from 'zod';

// Each stage opens together. Only the tails of required lanes feed the next stage.
export const workflowLayout = z
  .array(
    z
      .array(
        z.object({
          independent: z.boolean(),
          tasks: z.array(z.string().min(1)).min(1),
        }),
      )
      .min(1)
      .refine((stage) => stage.some((lane) => !lane.independent)),
  )
  .min(2)
  .refine((stages) => {
    const ids = stages.flat(1).flatMap((lane) => lane.tasks);
    return stages[0]?.length === 1 && stages[0][0].tasks.length === 1 && new Set(ids).size === ids.length;
  });
export type WorkflowLayout = z.infer<typeof workflowLayout>;
export type WorkflowNode = {
  id: string;
  label: string;
  stage: number;
  lane: number;
  offset: number;
  independent: boolean;
  parents: string[];
};
export function workflowNodes(layout: WorkflowLayout) {
  const nodes: WorkflowNode[] = [];
  let incoming: string[] = [];
  layout.forEach((stage, s) => {
    stage.forEach(({ tasks, independent }, l) => {
      tasks.forEach((id, i) =>
        nodes.push({
          id,
          stage: s,
          lane: l,
          offset: i,
          independent,
          label:
            String(s + 1).padStart(2, '0') +
            (stage.length > 1 ? (l < 26 ? String.fromCharCode(65 + l) : '-' + (l + 1)) : '') +
            (tasks.length > 1 ? '.' + (i + 1) : ''),
          parents: i ? [tasks[i - 1]] : incoming,
        }),
      );
    });
    incoming = stage.flatMap((lane) => (lane.independent ? [] : [lane.tasks[lane.tasks.length - 1]]));
  });
  return nodes;
}

// Planning can add external dependencies, but a route must never wait for
// a downstream or parallel task it promises to run independently.
export function workflowConflict(nodes: WorkflowNode[], requirements: Map<string, string[]>) {
  const ancestors = new Map<string, Set<string>>();
  const ids = new Set(nodes.map((n) => n.id));
  for (const { parents, id } of nodes) {
    const earlier = new Set(parents);
    for (const parent of parents) for (const value of ancestors.get(parent) ?? []) earlier.add(value);
    ancestors.set(id, earlier);
    const missing = requirements.get(id)?.find((dep) => dep !== id && ids.has(dep) && !earlier.has(dep));
    if (missing)
      return 'Planning requires ' + missing + ' before ' + id + '. Move it onto a required path before this step.';
  }
  return undefined;
}

/** Task ids that both the builder and a saved sheet accept. */
export const WORKFLOW_TASK_ID = /^[-a-zA-Z0-9_]{1,64}$/;

type Dependencies = { id: string; dependsOn: string[] }[];
const idSet = (ids: string[]) => JSON.stringify([...ids].sort());

function describes(layout: WorkflowLayout, items: Dependencies) {
  const nodes = workflowNodes(layout);
  const wanted = new Map(items.map((item) => [item.id, idSet(item.dependsOn)]));
  return nodes.length === items.length && nodes.every((n) => wanted.get(n.id) === idSet(n.parents));
}

function deriveLayout(items: Dependencies): WorkflowLayout | undefined {
  const waiting = new Map<string, { after: string[]; ids: string[] }>();
  for (const { id, dependsOn } of items) {
    const group = waiting.get(idSet(dependsOn)) ?? { after: dependsOn, ids: [] };
    group.ids.push(id);
    waiting.set(idSet(dependsOn), group);
  }
  const take = (after: string[]) => {
    const group = waiting.get(idSet(after));
    waiting.delete(idSet(after));
    return group?.ids;
  };
  const layout: WorkflowLayout = [];
  for (let heads = take([]); heads; ) {
    const lanes = heads.map((id) => [id]);
    // Beside other paths, a lone follow-up extends its own path.
    if (lanes.length > 1)
      for (const lane of lanes)
        while (waiting.get(idSet(lane.slice(-1)))?.ids.length === 1) lane.push(take(lane.slice(-1))![0]);
    const ends = lanes.map((lane) => lane[lane.length - 1]);
    const join = [...waiting.values()].find(({ after }) => after.every((id) => ends.includes(id)))?.after ?? ends;
    layout.push(lanes.map((tasks, i) => ({ tasks, independent: !join.includes(ends[i]) })));
    heads = take(join);
  }
  const valid = workflowLayout.safeParse(layout);
  return valid.success && describes(valid.data, items) ? valid.data : undefined;
}

/**
 * The route for a saved workflow, or undefined when its dependencies do not
 * fit one. A stored route applies only while it still matches the tasks, so a
 * hand edit of the file wins.
 */
export function layoutFromTasks(items: Dependencies, stored?: unknown): WorkflowLayout | undefined {
  // Sheet scalars are read back as text.
  const parsed = workflowLayout.safeParse(
    stored && JSON.parse(JSON.stringify(stored), (key, value) => (key === 'independent' ? String(value) === 'true' : value)),
  );
  return parsed.success && describes(parsed.data, items) ? parsed.data : deriveLayout(items);
}

/** The route to store beside the tasks, only when the tasks alone do not give it back. */
export function layoutToStore(layout: WorkflowLayout, items: Dependencies): WorkflowLayout | undefined {
  return JSON.stringify(deriveLayout(items)) === JSON.stringify(layout) ? undefined : layout;
}
