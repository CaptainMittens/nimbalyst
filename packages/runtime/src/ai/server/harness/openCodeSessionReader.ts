/**
 * Reads one session from the running OpenCode server. The Electron endpoint uses it to follow the
 * parent chain of a subagent session up to the session that Nimbalyst made.
 *
 * It sits in the runtime because only the runtime package declares `@opencode-ai/sdk`.
 */
import type { createOpencodeClient } from '@opencode-ai/sdk/client';
import { loadOpenCodeSdkClientModule } from '../providers/openCode/OpenCodeSdkClient';
import { OpenCodeServerManager } from '../protocols/OpenCodeSDKProtocol';

/** The part of the SDK client that this file uses. */
type SessionReaderClient = Pick<ReturnType<typeof createOpencodeClient>, 'session'>;

/**
 * Reads one OpenCode session with `client.session.get`.
 *
 * Args:
 *     openCodeSessionId::string
 *         The OpenCode session id to read.
 *     deps::{ createClient?: (opts: { baseUrl: string }) => unknown }
 *         Optional. A test passes a fake client maker here. The default is the SDK client maker.
 *
 * Returns:
 *     Promise<{ id: string; parentID?: string }>
 *         The id and the parent id of the session. A root session has no parent id.
 *
 * Throws:
 *     Error
 *         When the id is empty, the server gives no session data, or the SDK cannot load.
 */
export async function readOpenCodeSession(
  openCodeSessionId: string,
  deps?: { createClient?: (opts: { baseUrl: string }) => unknown },
): Promise<{ id: string; parentID?: string }> {
  if (!openCodeSessionId) throw new Error('readOpenCodeSession needs an OpenCode session id');
  const createClient = deps?.createClient ?? (await loadOpenCodeSdkClientModule()).createOpencodeClient;
  const client = createClient({ baseUrl: OpenCodeServerManager.getInstance().baseUrl }) as SessionReaderClient;
  const result = await client.session.get({ path: { id: openCodeSessionId } });
  if (!result.data) throw new Error(`OpenCode returned no session for id ${openCodeSessionId}`);
  return { id: result.data.id, parentID: result.data.parentID };
}
