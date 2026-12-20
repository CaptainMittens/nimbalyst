import { createHash } from 'node:crypto';
import { z } from 'zod';
import { checkpoint, reviewEntry, type ReviewResponse } from '../../shared/commandCenterRecap';
import { getAuthState } from '../services/StytchAuthService';
import PrivateSettingsStore from '../utils/privateSettingsStore';
import { resolveSenderRequestedWorkspace } from '../window/windowState';

const scope = z.object({ workspacePath: z.string().min(1), account: z.string().min(1).nullable() });
const request = z.discriminatedUnion('action', [
  scope.extend({ action: z.literal('read') }),
  scope.extend({
    action: z.literal('mark'),
    revision: z.number().int().nonnegative(),
    entries: z.array(reviewEntry).min(1),
  }),
]);

// Serialize reviews in the main process. Two windows cannot overwrite each
// other's reviews between checking the revision and saving the merged state.
export function commandCenterRecap(event: Electron.IpcMainInvokeEvent, raw: unknown): ReviewResponse {
  const invalid = { success: false as const, message: 'Recap unavailable for this account or project.' };
  const parsed = request.safeParse(raw);
  if (!parsed.success) return invalid;
  const input = parsed.data;
  const { workspacePath, account } = input;
  if (resolveSenderRequestedWorkspace(event, workspacePath) !== workspacePath) return invalid;
  const auth = getAuthState();
  if ((auth.isAuthenticated ? auth.user?.user_id : null) !== account) return invalid;

  try {
    const key = createHash('sha256')
      .update(JSON.stringify([account, workspacePath]))
      .digest('hex');
    const store = new PrivateSettingsStore({ name: 'command-center-reviews-' + key });
    const saved = checkpoint.parse(store.get('review') ?? {});
    if (input.action === 'read') return { success: true, ...saved };
    if (input.revision !== saved.revision) {
      return { success: false, message: 'Another window marked changes seen. Reload the recap before saving.' };
    }
    const merged = new Map(saved.entries.map((entry) => [entry.id, entry]));
    for (const entry of input.entries) merged.set(entry.id, entry);
    const next = { revision: saved.revision + 1, lastReviewedAt: Date.now(), entries: [...merged.values()] };
    store.set('review', next);
    return { success: true, ...next };
  } catch {
    return {
      success: false,
      message: 'Could not read or save this project’s review. Reload the recap to try again.',
    };
  }
}
