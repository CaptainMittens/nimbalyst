import type { HarnessStack } from '@nimbalyst/runtime/ai/server/harness';
import { database } from '../../database/PGLiteDatabaseWorker';

// Ordinary session updates strip the protected harness key. Match the host stop
// path's atomic JSON merge so concurrent prompt and stop metadata survive.
export async function writeSessionStack(id: string, harness: HarnessStack) {
  const result = await database.query<{ id: string }>(
    "UPDATE ai_sessions SET metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb WHERE id = $2 RETURNING id",
    [JSON.stringify({ harness }), id],
  );
  if (!result.rows.length) throw new Error('Session no longer exists.');
}
