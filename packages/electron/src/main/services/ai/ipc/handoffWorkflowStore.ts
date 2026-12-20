import { createHash } from 'node:crypto';
import { safeStorage } from 'electron';
import { z } from 'zod';
import PrivateSettingsStore from '../../../utils/privateSettingsStore';
import { workflowStep } from '../../../../shared/commandCenterHandoff';
import { workflowLayout } from '../../../../shared/visualWorkflow';

const savedWorkflow = z
  .object({
    id: z.string().uuid(),
    owner: z.string().nullable(),
    steps: z.array(workflowStep.extend({ identity: z.string(), criteria: z.string() })).min(1),
    index: z.number().int().nonnegative(),
    graph: z
      .object({
        layout: workflowLayout,
        criteria: z.string(),
        titles: z.array(z.string()),
        queuedIds: z.array(z.string()),
        acceptedIds: z.array(z.string()),
      })
      .optional(),
    state: z.enum(['waiting', 'claimed', 'queued', 'stopped']),
    message: z.string(),
  })
  .refine((w) => w.index < w.steps.length);
export type SavedWorkflow = z.infer<typeof savedWorkflow>;
let settings: PrivateSettingsStore | undefined;

// Never put executable schedules in the project. Bind the protected payload
// to both the account and project, including when the user has signed out.
export function workflowStore(owner: string | null, workspacePath: string) {
  const key = createHash('sha256')
    .update(JSON.stringify([owner, workspacePath]))
    .digest('hex');
  const store = (settings ??= new PrivateSettingsStore({ name: 'command-center-workflows' }));
  const read = () => z.record(z.string(), z.string()).parse(store.get(key) ?? {});
  function load() {
    return Object.entries(read()).map(([id, encoded]) => {
      const raw = safeStorage.decryptString(Buffer.from(encoded, 'base64'));
      const workflow = savedWorkflow.parse(JSON.parse(raw));
      if (
        workflow.owner !== owner ||
        workflow.id !== id ||
        workflow.steps.some((s) => s.request.workspacePath !== workspacePath)
      )
        throw new Error('Workflow scope changed');
      return workflow;
    });
  }
  function save(workflow: SavedWorkflow) {
    if (
      !safeStorage.isEncryptionAvailable() ||
      (process.platform === 'linux' && safeStorage.getSelectedStorageBackend?.() === 'basic_text')
    )
      throw new Error('Private workflow storage unavailable');
    const entries = read();
    entries[workflow.id] = safeStorage
      .encryptString(JSON.stringify(savedWorkflow.parse(workflow)))
      .toString('base64');
    store.set(key, entries);
  }
  function remove(id: string) {
    const entries = read();
    delete entries[id];
    store.set(key, entries);
  }
  return { load, save, remove };
}
