import { getSessionHarness } from '../../harness/getSessionHarness';

/**
 * Tells if a session had a harness when its turn started. The provider reads the stored harness
 * stack once at the start of each turn and hands the answer to the harness gate. Later, when the
 * stack cannot be read, the gate denies only a session that started with a harness.
 *
 * Args:
 *     sessionId::string | undefined
 *         The session to check. Undefined means no session, so no harness.
 *
 * Returns:
 *     Promise<boolean>
 *         True when the stored stack has at least one layer. False when it has none, when there is
 *         no session id, or when the stack cannot be read. It never throws.
 */
export async function wasStartedHarnessed(sessionId: string | undefined): Promise<boolean> {
  if (!sessionId) return false;
  try {
    return (await getSessionHarness(sessionId)).layers.length > 0;
  } catch {
    return false;
  }
}
