// @vitest-environment node
import { afterEach, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Runs the real `codex-shell-hook.cjs` script as a child process against a fake receiver
 * on 127.0.0.1, and checks what it posts and what it prints.
 */

const SCRIPT = new URL('../../../../../resources/codex-shell-hook.cjs', import.meta.url).pathname;
const STDIN_OBJ = {
  hook_event_name: 'PreToolUse',
  tool_use_id: 't1',
  tool_name: 'Bash',
  tool_input: { command: 'rm -rf build' },
  cwd: '/w',
  session_id: 'codex-thread',
  turn_id: 'turn-1',
  extra_future_key: { nested: [1, 2, 3] },
};

type Reply = { status: number; body: string } | 'hang';
const REPLIES: Record<string, Reply> = {
  ok: { status: 200, body: '{"decision":"no-decision"}' },
  'deny-reply': { status: 200, body: '{"decision":"deny","reason":"Harness rule r1: no"}' },
  'a 503 reply': { status: 503, body: '{"decision":"no-decision"}' },
  'an invalid reply body': { status: 200, body: 'this is not json' },
  'POST timeout': 'hang',
};

let lastBody: Record<string, unknown> | undefined;
let server: http.Server | undefined;

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
  lastBody = undefined;
});

/** Starts the fake receiver. It answers each post with `reply`. Returns its URL. */
async function startReceiver(reply: Reply): Promise<string> {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      lastBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (reply === 'hang') return;
      res.writeHead(reply.status).end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/token`;
}

/** Runs the script with the given stdin text and extra environment. Returns what it printed. */
function runScript(stdin: string, env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('NIMBALYST_')));
    const child = spawn(process.execPath, [SCRIPT], { env: { ...clean, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
    child.on('error', reject);
    child.on('exit', () => resolve(out));
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}

/**
 * Runs one named case. `ok`, `deny-reply` and the reply cases start a receiver with that
 * reply. The other names break one thing: the input, the URL or the connection.
 */
async function run(kind: string, extraEnv: Record<string, string> = {}): Promise<string> {
  const env: Record<string, string> = { NIMBALYST_SESSION_ID: 's1', ...extraEnv };
  let stdin = JSON.stringify(STDIN_OBJ);
  if (kind in REPLIES) env.NIMBALYST_SHELL_HOOK_URL = await startReceiver(REPLIES[kind]);
  else if (kind === 'POST error') env.NIMBALYST_SHELL_HOOK_URL = 'http://127.0.0.1:1/token';
  else if (kind === 'input over 2 MiB') {
    env.NIMBALYST_SHELL_HOOK_URL = await startReceiver(REPLIES.ok);
    stdin = JSON.stringify({ ...STDIN_OBJ, tool_input: { command: 'x'.repeat(2 * 1024 * 1024 + 10) } });
  } else if (kind === 'bad JSON') {
    env.NIMBALYST_SHELL_HOOK_URL = await startReceiver(REPLIES.ok);
    stdin = '{not json';
  }
  // The case 'no URL' sets no URL at all.
  return runScript(stdin, env);
}

/** Reads `hookSpecificOutput.permissionDecision` out of the printed text. */
const decisionOf = (printed: string) => JSON.parse(printed).hookSpecificOutput.permissionDecision;

it('the POST body holds every stdin key unchanged plus nimbalyst_session_id', async () => {
  const url = await startReceiver(REPLIES.ok);
  await runScript(JSON.stringify(STDIN_OBJ), { NIMBALYST_SHELL_HOOK_URL: url, NIMBALYST_SESSION_ID: 's1' });
  expect(lastBody).toEqual({ ...STDIN_OBJ, nimbalyst_session_id: 's1' });
});

it('a deny reply prints deny JSON', async () => expect(decisionOf(await run('deny-reply'))).toBe('deny'));

it('tool_input reaches the gate', async () => {
  await run('ok');
  expect(lastBody?.tool_input).toEqual({ command: 'rm -rf build' });
});

it.each(['input over 2 MiB', 'bad JSON', 'no URL', 'POST error', 'POST timeout', 'a 503 reply', 'an invalid reply body'])(
  'NIMBALYST_HARNESS=1 and %s prints deny',
  async (kind) => expect(decisionOf(await run(kind, { NIMBALYST_HARNESS: '1' }))).toBe('deny'),
  // The 'POST timeout' case waits the full 15 s hook limit with real timers, so allow 30 s.
  30_000,
);

it('the POST timeout reads 15,000 ms', () => expect(readFileSync(SCRIPT, 'utf8')).toMatch(/timeout:\s*15000/));
