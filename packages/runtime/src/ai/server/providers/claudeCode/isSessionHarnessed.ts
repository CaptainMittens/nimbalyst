import { getSessionHarness } from '../../../adapters/sessionStore';

/**
 * Tells if a session runs a harness. A provider asks this before it opens its own fallback
 * permission prompt, because that prompt cannot keep a harness "ask" human-only.
 *
 * @param sessionId - The session to check. Undefined means no session, so no harness.
 * @returns True when the harness stack of the session has at least one layer. A stack that
 *   cannot be read also gives true, so a broken store never lets the fallback prompt open
 *   (fail closed). The function never throws.
 */
export async function isSessionHarnessed(sessionId: string | undefined): Promise<boolean> {
  if (!sessionId) return false;
  try {
    return (await getSessionHarness(sessionId)).layers.length > 0;
  } catch {
    return true;
  }
}
