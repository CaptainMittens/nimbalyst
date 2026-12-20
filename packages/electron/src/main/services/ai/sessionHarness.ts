import { realpath, stat } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { parseHarness } from '@nimbalyst/extension-sdk/harness';
import {
  HARNESS_SUPPORTED_PROVIDERS,
  assertHarnessSupported,
  snapshotLayer,
  selectedHarness,
  stackHash,
  type HarnessStack,
} from '@nimbalyst/runtime/ai/server/harness';

const target = z.object({ workspacePath: z.string().min(1), sessionId: z.string().min(1) });
const assignment = z
  .object({
    version: z.literal(1),
    revision: z.string().uuid(),
    mode: z.enum(['review', 'monitor', 'enforce']),
    fileRef: z
      .object({
        folder: z.enum(['workspace', 'project', 'user']),
        name: z.string().regex(/^[A-Za-z0-9._-]+\.harness$/),
      })
      .strict(),
    sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
    ruleIds: z.array(z.string().min(1)).min(1),
    role: z.string().min(1).optional(),
  })
  .strict();
const request = z.union([
  target.strict(),
  target.extend({ expected: z.string().uuid().nullable(), next: assignment.nullable() }).strict(),
]);
type Assignment = z.infer<typeof assignment>;
type State = { stack: HarnessStack; provider: string; workspacePath: string; title?: string; supported?: boolean };
interface Dependencies {
  load(id: string): Promise<State>;
  busy(id: string): boolean;
  confirm(message: string): Promise<boolean>;
  write(id: string, stack: HarnessStack): Promise<void>;
}

const updating = new Set<string>();
export function isUpdatingHarness(id: string) {
  return updating.has(id);
}

async function snapshot(workspace: string, choice: Assignment) {
  if (choice.fileRef.folder === 'user') throw new Error('Live rules require a project or workspace file.');
  const root = await realpath(workspace);
  const path = join(root, choice.fileRef.folder === 'project' ? '.nimbalyst/harnesses' : '', choice.fileRef.name);
  if ((await realpath(path)) !== path || !(await stat(path)).isFile())
    throw new Error('Choose a regular harness file inside this workspace.');
  const layer = await snapshotLayer('session', path);
  if (layer.sha256 !== choice.sourceDigest) throw new Error('Harness changed. Reopen and confirm the saved version.');
  if (choice.mode === 'review') throw new Error('Review does not create a live layer.');
  layer.selection = { mode: choice.mode, ruleIds: choice.ruleIds, role: choice.role, revision: choice.revision };
  const parsed = parseHarness(layer.text).harness;
  if (!parsed) throw new Error('Invalid harness.');
  selectedHarness(layer, parsed);
  return layer;
}

export async function sessionHarnessRequest(value: unknown, deps: Dependencies) {
  const input = request.parse(value);
  const { sessionId: id, workspacePath } = input;
  const load = async () => {
    const state = await deps.load(id);
    if (!isAbsolute(workspacePath) || !state.workspacePath || resolve(workspacePath) !== resolve(state.workspacePath))
      throw new Error('Session does not belong to this workspace.');
    const saved = assignment.nullish().parse(state.stack.picker) ?? null;
    return { ...state, saved };
  };
  const initial = await load();
  const { provider, stack, saved } = initial;
  const describe = (current: Assignment | null, layers: HarnessStack['layers']) => ({
    assignment: current,
    provider,
    baseLayers: layers.length - (current && current.mode !== 'review' ? 1 : 0),
    live: initial.supported !== false && HARNESS_SUPPORTED_PROVIDERS.includes(provider),
  });
  if (!('next' in input)) return describe(saved, stack.layers);
  const ensureIdle = () => {
    if (deps.busy(id)) throw new Error('Wait for the current turn to finish before changing rules.');
  };
  if (updating.has(id) || (saved?.revision ?? null) !== input.expected)
    throw new Error('Selection changed. Reopen Harness.');
  ensureIdle();
  updating.add(id);
  try {
    const next = input.next && { ...input.next, revision: randomUUID() };
    // A picker can replace only its own exact revision. Preserve all layers
    // installed by the host at creation or inherited through a parent.
    const layers = stack.layers.filter(
      (layer) => !(saved && layer.source === 'session' && layer.selection?.revision === saved.revision),
    );
    const wasLive = saved && saved.mode !== 'review';
    if (wasLive && layers.length !== stack.layers.length - 1)
      throw new Error('Live selection and snapshot disagree. No policy was changed.');
    const live = next && next.mode !== 'review';
    if (live && next) {
      if (initial.supported === false) throw new Error('This provider transport does not support live rules.');
      if (!HARNESS_SUPPORTED_PROVIDERS.includes(provider))
        throw new Error('This provider has no live harness adapter.');
      layers.push(await snapshot(workspacePath, next));
      assertHarnessSupported(provider, { layers });
    }
    if (live || wasLive) {
      const change = next
        ? next.mode + ' · ' + next.fileRef.name + ' · ' + next.ruleIds.join(', ') + (next.role ? ' · ' + next.role : '')
        : 'Detach session selection';
      if (
        !(await deps.confirm(
          [
            initial.title || 'Session',
            id,
            workspacePath,
            change,
            'Other policy layers and host protections still apply.',
            provider === 'openai-codex' ? 'Codex can run a tool if its hook crashes.' : '',
          ].join('\n'),
        ))
      )
        throw new Error('Change cancelled.');
    }
    if (live && next) {
      // A user can leave the confirmation open while another editor saves.
      // Do not claim that an older snapshot is the version just confirmed.
      await snapshot(workspacePath, next);
    }
    const fresh = await load();
    if (
      fresh.saved?.revision !== saved?.revision ||
      fresh.supported !== initial.supported ||
      fresh.provider !== provider ||
      stackHash(fresh.stack) !== stackHash(stack)
    )
      throw new Error('Session changed. Reopen Harness.');
    ensureIdle();
    await deps.write(id, { ...stack, layers, picker: next });
    return describe(next, layers);
  } finally {
    updating.delete(id);
  }
}
