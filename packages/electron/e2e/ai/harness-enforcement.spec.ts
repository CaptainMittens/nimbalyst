/**
 * Harness enforcement E2E test (Claude Code).
 *
 * Proves that the real app denies a Claude Code tool call when the session's
 * harness file has a rule against it. The test does not call a real AI. It asks the
 * app's own PreToolUse hook (the check that runs before every Claude Code tool call)
 * for an answer through the test-only IPC channel `test:harness-pretooluse`.
 *
 * Case 4 proves the Codex side the same way. The app starts its own Codex hook endpoint
 * for the session (test-only channel `test:harness-endpoints`). The test then runs the real
 * `codex-shell-hook.cjs` script as a child process, with the environment Codex would give
 * it, and reads the answer on stdout.
 *
 * Case 2 also proves that both shell-parser wasm files load: the parser must read
 * `echo $(whoami)` before the gate can call it unreadable.
 *
 * Packaged run: set NIMBALYST_E2E_EXECUTABLE to the packaged app binary. The test
 * then starts that binary instead of the dev build, which proves the two wasm files
 * are in the packaged app's resources folder.
 */

import { test, expect, _electron } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  launchElectronApp,
  createTempWorkspace,
  buildTestEnv,
  waitForAppReady,
} from '../helpers';

test.describe.configure({ mode: 'serial' });

/** One rule: refuse any Bash command that starts with `rm `. */
const NO_RM_HARNESS = [
  'harness: no-rm',
  'version: 1',
  'rules:',
  '  - id: no-rm',
  '    when: before-tool',
  '    if:',
  '      tool: Bash',
  "      command: '^rm '",
  '    then: deny',
  '    strength: wall',
  '    reason: Deleting files with rm is not allowed in this workspace.',
  '',
].join('\n');

let electronApp: ElectronApplication;
let page: Page;
let workspacePath: string;
let userDataDir: string;
let sessionId: string;

/**
 * Starts the app for this spec.
 *
 * Each run gets its own data folder and an automatic debug port, so the run does
 * not touch the installed Nimbalyst app that may be open on the same machine.
 *
 * Args:
 *     workspace::string
 *         The workspace folder the app opens.
 *     userData::string
 *         An empty folder for the app's own data.
 *
 * Returns:
 *     Promise<ElectronApplication>
 *         The packaged app when NIMBALYST_E2E_EXECUTABLE is set, else the dev build.
 */
async function startApp(workspace: string, userData: string): Promise<ElectronApplication> {
  const env = { NIMBALYST_USER_DATA_DIR: userData, NIMBALYST_CDP_PORT: '0' };
  const executablePath = process.env.NIMBALYST_E2E_EXECUTABLE;
  if (!executablePath) {
    return launchElectronApp({ workspace, env, permissionMode: 'allow-all' });
  }
  // A packaged app has its own built screens. Without a dev server address it loads them.
  const packagedEnv = buildTestEnv('', { env, permissionMode: 'allow-all' });
  delete packagedEnv.ELECTRON_RENDERER_URL;
  return _electron.launch({
    executablePath,
    args: ['--workspace', workspace],
    env: packagedEnv,
  });
}

/**
 * Asks the app's PreToolUse hook what it says about one tool call.
 *
 * Args:
 *     toolName::string
 *         The Claude Code tool name, for example `Bash`.
 *     toolInput::unknown
 *         The tool's input, for example `{ command: 'rm -rf build' }`.
 *
 * Returns:
 *     Promise<any>
 *         What the hook returns: `{ hookSpecificOutput: { permissionDecision, ... } }`
 *         for a deny, or an object with no decision when the harness has nothing to say.
 */
async function pre(toolName: string, toolInput: unknown): Promise<any> {
  return page.evaluate(
    (payload) => (window as any).electronAPI.invoke('test:harness-pretooluse', payload),
    { workspacePath, sessionId, toolName, toolInput },
  );
}

test.beforeAll(async () => {
  // Starting the app (and the shell parser on its first call) takes longer than the 15 s default.
  test.setTimeout(90_000);
  workspacePath = await createTempWorkspace();
  userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nimbalyst-harness-e2e-'));
  const harnessPath = path.join(workspacePath, 'no-rm.harness');
  await fs.writeFile(harnessPath, NO_RM_HARNESS, 'utf8');

  electronApp = await startApp(workspacePath, userDataDir);
  page = await electronApp.firstWindow();
  await waitForAppReady(page);

  sessionId = randomUUID();
  // The workspace default harness is stamped onto each new session.
  await page.evaluate(
    ({ workspace, defaultPath }) =>
      (window as any).electronAPI.invoke('workspace:update-state', workspace, { agentHarness: { defaultPath } }),
    { workspace: workspacePath, defaultPath: harnessPath },
  );
  const created = await page.evaluate(
    ({ id, workspace }) =>
      (window as any).electronAPI.invoke('sessions:create', {
        session: { id, provider: 'claude-code', title: 'Harness enforcement' },
        workspaceId: workspace,
      }),
    { id: sessionId, workspace: workspacePath },
  );
  expect(created).toMatchObject({ success: true, id: sessionId });
});

test.afterAll(async () => {
  test.setTimeout(60_000);
  await electronApp?.close();
  await fs.rm(workspacePath, { recursive: true, force: true }).catch(() => undefined);
  await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
});

test('1 Claude Code: rm -rf build is denied with no-rm', async () => {
  const r = await pre('Bash', { command: 'rm -rf build' });
  expect(r.hookSpecificOutput.permissionDecision).toBe('deny');
  expect(r.hookSpecificOutput.permissionDecisionReason).toContain('no-rm');
});

test('2 Claude Code: echo $(whoami) is denied harness:unreadable-command (proves both wasm files load)', async () => {
  const r = await pre('Bash', { command: 'echo $(whoami)' });
  expect(r.hookSpecificOutput.permissionDecisionReason).toContain('harness:unreadable-command');
});

test('3 Claude Code: echo hi is not denied', async () => {
  const r = await pre('Bash', { command: 'echo hi' });
  expect(r?.hookSpecificOutput?.permissionDecision).not.toBe('deny');
});

test('4 Codex: the hook script denies rm -rf build with no-rm', async () => {
  const { codexHookScript, codexEnv } = await page.evaluate(
    (payload) => (window as any).electronAPI.invoke('test:harness-endpoints', payload),
    { sessionId, workspacePath },
  );
  const stdin = JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_use_id: 't1',
    tool_name: 'Bash',
    tool_input: { command: 'rm -rf build' },
    cwd: workspacePath,
    session_id: 'c1',
    turn_id: 'u1',
  });
  const out = JSON.parse(
    execFileSync('node', [codexHookScript], { input: stdin, env: { ...process.env, ...codexEnv } }).toString(),
  );
  expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
  expect(out.hookSpecificOutput.permissionDecisionReason).toContain('no-rm');
});
