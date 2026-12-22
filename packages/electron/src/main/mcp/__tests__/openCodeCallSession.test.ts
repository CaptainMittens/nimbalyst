// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { OPENCODE_SESSION_ARGUMENT } from '@nimbalyst/runtime/ai/server/harness/openCodeHarnessHostTypes';

const updateMeta = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ content: [{ type: 'text', text: 'ok' }] })));
vi.mock('../sessionNamingServer', async importOriginal => ({
  ...await importOriginal<object>(), dispatchSessionMetaTool: updateMeta,
}));

import { createSharedMcpServer } from '../httpServer';
import { setOpenCodeSessionResolver } from '../openCodeCallSession';

/** Call a tool over a connection that chat-b opened, and give the session and arguments that the handler got. */
async function callOverConnectionOfB(args: Record<string, unknown>) {
  const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
  const server = createSharedMcpServer('/project', 'chat-b', { kind: 'firstParty', configKey: 'nimbalyst' });
  const client = new Client({ name: 'opencode', version: '1' });
  await server.connect(serverWire);
  await client.connect(clientWire);
  try {
    await client.callTool({ name: 'update_session_meta', arguments: args });
  } finally {
    await client.close();
    await server.close();
  }
  const [, received, sessionId] = updateMeta.mock.calls.at(-1)!;
  return { received, sessionId };
}

afterEach(() => setOpenCodeSessionResolver(null));

it('runs an OpenCode call for the chat that made it, not for the chat that opened the connection', async () => {
  setOpenCodeSessionResolver(async id => (id === 'ses_a' ? 'chat-a' : null));
  expect(await callOverConnectionOfB({ phase: 'planning', [OPENCODE_SESSION_ARGUMENT]: 'ses_a' }))
    .toEqual({ received: { phase: 'planning' }, sessionId: 'chat-a' });
});

it('uses the chat of the connection when the call names no session or an unknown one', async () => {
  setOpenCodeSessionResolver(async () => null);
  expect(await callOverConnectionOfB({ phase: 'planning' })).toEqual({ received: { phase: 'planning' }, sessionId: 'chat-b' });
  expect(await callOverConnectionOfB({ phase: 'planning', [OPENCODE_SESSION_ARGUMENT]: 'ses_x' }))
    .toEqual({ received: { phase: 'planning' }, sessionId: 'chat-b' });
});
