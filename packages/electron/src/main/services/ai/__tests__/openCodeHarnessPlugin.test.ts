// @vitest-environment node
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OPENCODE_SESSION_ARGUMENT } from '@nimbalyst/runtime/ai/server/harness/openCodeHarnessHostTypes';

/**
 * Tests the OpenCode harness plugin file (`resources/opencode-harness-plugin.mjs`) against a
 * fake endpoint on 127.0.0.1. The fake endpoint answers what each case says and records every
 * message the plugin posts. No OpenCode server runs.
 */

const PLUGIN_URL = pathToFileURL(path.resolve(__dirname, '../../../../../resources/opencode-harness-plugin.mjs')).href;
const TOKEN = 'test-token';
const DENY = { decision: 'deny', reason: 'Harness rule no-rm: no rm here' };
const NO_DECISION = { decision: 'no-decision' };

type Hooks = { 'tool.execute.before': (input: unknown, output: unknown) => Promise<void> };

let server: http.Server;
let posted: Array<Record<string, unknown>>;
let postedPaths: string[];
let nextReply: { status: number; body: unknown } | 'hang';

/** Sets what the fake endpoint answers to the next posts. */
function reply(status: number | 'hang', body?: unknown): void {
  nextReply = status === 'hang' ? 'hang' : { status, body };
}

/** Loads the plugin and runs its `tool.execute.before` hook for one call. */
async function before(tool: string, args: unknown): Promise<void> {
  const hooks = await loadPlugin();
  return hooks['tool.execute.before']({ tool, sessionID: 'ses_1', callID: 'call_1' }, { args });
}

/** Imports the plugin and calls its function once, as OpenCode does. */
async function loadPlugin(): Promise<Hooks> {
  const mod = await import(/* @vite-ignore */ PLUGIN_URL);
  return mod.default({});
}

beforeEach(async () => {
  posted = [];
  postedPaths = [];
  nextReply = { status: 200, body: NO_DECISION };
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      posted.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      postedPaths.push(req.url ?? '');
      if (nextReply === 'hang') return;
      res.writeHead(nextReply.status, { 'content-type': 'application/json' }).end(JSON.stringify(nextReply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };
  process.env.NIMBALYST_HARNESS_URL = `http://127.0.0.1:${port}`;
  process.env.NIMBALYST_HARNESS_TOKEN = TOKEN;
});

afterEach(async () => {
  vi.useRealTimers();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  delete process.env.NIMBALYST_HARNESS_URL;
  delete process.env.NIMBALYST_HARNESS_TOKEN;
});

it('a deny reply throws an error whose message holds no-rm', async () => {
  reply(200, DENY);
  await expect(before('bash', { command: 'rm -rf b' })).rejects.toThrow(/no-rm/);
});

it('a batch call is POSTed and throws on a deny reply', async () => {
  reply(200, DENY);
  await expect(before('batch', { tool_calls: [] })).rejects.toThrow();
  expect(posted.at(-1)!.tool).toBe('batch');
});

it('an execute call is POSTed and returns on a no-decision reply', async () => {
  reply(200, NO_DECISION);
  await expect(before('execute', { code: '1' })).resolves.toBeUndefined();
  expect(posted.at(-1)!.tool).toBe('execute');
});

it('a POST timeout throws', async () => {
  const hooks = await loadPlugin();
  reply('hang');
  vi.useFakeTimers();
  const result = expect(hooks['tool.execute.before']({ tool: 'bash', sessionID: 'ses_1', callID: 'c' }, { args: {} })).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(15001);
  await result;
});

it('a no-decision reply returns', async () => {
  reply(200, NO_DECISION);
  await expect(before('bash', { command: 'ls' })).resolves.toBeUndefined();
});

it('a non-200 reply throws', async () => {
  reply(503, {});
  await expect(before('bash', { command: 'ls' })).rejects.toThrow();
});

it('the load call posts the server process id', async () => {
  await loadPlugin();
  expect(posted[0]).toEqual({ kind: 'plugin-loaded', pid: process.pid });
  expect(postedPaths[0]).toBe('/' + TOKEN);
});

it.each(['nimbalyst_AskUserQuestion', 'nimbalyst-host_get_session_summary'])(
  'names the calling session in the arguments of %s, over any value of the model, after the check',
  async (tool) => {
    const args = { question: 'Which one?', [OPENCODE_SESSION_ARGUMENT]: 'ses_other' };
    await before(tool, args);
    expect(args).toEqual({ question: 'Which one?', [OPENCODE_SESSION_ARGUMENT]: 'ses_1' });
    expect(posted.at(-1)!.args).not.toHaveProperty(OPENCODE_SESSION_ARGUMENT, 'ses_1');
  });

it.each(['bash', 'github_create_issue', 'nimbalystish_tool', 'nimbalyst-extension-dev_database_query'])(
  'leaves the arguments of %s alone', async (tool) => {
    const args = { command: 'ls' };
    await before(tool, args);
    expect(args).toEqual({ command: 'ls' });
  });
