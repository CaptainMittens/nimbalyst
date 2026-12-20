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
