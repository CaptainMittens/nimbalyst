// Main process only. This file reaches Node `fs` and `crypto` through `stampHarness`,
// so the renderer must never import it, and `sessionStore.ts` must not import it.
import { getSessionStore, getWorkspaceDefaultPath } from '../../adapters/sessionStore';
import type { HarnessStack } from './harnessStack';
import { resumeHarnessMetadata } from './stampHarness';

/**
 * Reads the harness stack of a session. A session that stores no stack (one stamped
 * before the harness existed) gets the current workspace default.
 *
 * Args:
 *     sessionId::string
 *         The id of the session.
 *
 * Returns:
 *     Promise<HarnessStack>
 *         The stored stack unchanged, else a stack with the workspace default layer,
 *         else `{ layers: [] }`.
 *
 * Throws:
 *     Error
 *         When the session does not exist, or when the default file is missing or broken.
 */
export async function getSessionHarness(sessionId: string): Promise<HarnessStack> {
  const session = await getSessionStore().get(sessionId);
  if (!session) {
    throw new Error(`Session not found: ${sessionId}`);
  }
  const workspacePath = session.workspacePath ?? '';
  return resumeHarnessMetadata(session, {
    workspacePath,
    workspaceDefaultPath: workspacePath ? getWorkspaceDefaultPath(workspacePath) : undefined,
  });
}
