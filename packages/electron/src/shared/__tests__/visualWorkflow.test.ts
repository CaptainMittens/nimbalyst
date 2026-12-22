// @vitest-environment node
import { expect, it } from 'vitest';
import { layoutFromTasks, layoutToStore, workflowNodes, type WorkflowLayout } from '../visualWorkflow';

const lane = (tasks: string, independent = false) => ({ independent, tasks: tasks.split(' ') });
const tasksOf = (layout: WorkflowLayout) => workflowNodes(layout).map(({ id, parents }) => ({ id, dependsOn: parents }));
const asText = (layout?: WorkflowLayout) =>
  layout && JSON.parse(JSON.stringify(layout), (_key, value) => (typeof value === 'boolean' ? String(value) : value));

it('reopens every kind of route exactly as it was saved', () => {
  const routes: WorkflowLayout[] = [
    [[lane('a')], [lane('b')], [lane('c'), lane('d')], [lane('e')]],
    [[lane('a')], [lane('b x'), lane('c'), lane('d', true)], [lane('e')], [lane('f')]],
    // These paths have the same prerequisites as a shorter route.
    [[lane('a')], [lane('b'), lane('c', true)], [lane('d')]],
    [[lane('a')], [lane('b'), lane('c', true)]],
  ];
  for (const route of routes) {
    const tasks = tasksOf(route);
    const stored = asText(layoutToStore(route, tasks));
    expect(layoutFromTasks(tasks, stored)).toEqual(route);
  }
  expect(layoutToStore(routes[0], tasksOf(routes[0]))).toBeUndefined();
});

it('ignores a stored route after a hand edit and rejects dependencies no route can show', () => {
  const stored = asText([[lane('a')], [lane('b'), lane('c')]]);
  const chain = [{ id: 'a', dependsOn: [] }, { id: 'b', dependsOn: ['a'] }, { id: 'c', dependsOn: ['b'] }];
  expect(layoutFromTasks(chain, stored)).toEqual([[lane('a')], [lane('b')], [lane('c')]]);
  for (const items of [
    [{ id: 'a', dependsOn: [] }, { id: 'b', dependsOn: [] }],
    [{ id: 'a', dependsOn: ['b'] }, { id: 'b', dependsOn: ['a'] }],
    [...chain, { id: 'd', dependsOn: ['a', 'c'] }],
    [...chain, { id: 'd', dependsOn: ['gone'] }],
  ])
    expect(layoutFromTasks(items)).toBeUndefined();
});
