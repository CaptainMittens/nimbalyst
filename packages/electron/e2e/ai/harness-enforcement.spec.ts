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
 * Cases 5 and 6 prove the OpenCode side. Case 5 loads the real plugin file and calls its
 * `tool.execute.before` hook. Case 6 starts the real `opencode serve` (CLI 1.19.5), checks that it
 * loads the plugin and posts its own process id, and checks that a session made in a second
 * folder can be read back without a folder name, as the app's session reader does.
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
import { execFileSync, spawn } from 'child_process';
import { openAIChatWithSession } from '../utils/testHelpers';
import { createHash, randomUUID } from 'crypto';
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

/**
 * Calls one IPC channel of the app's main process.
 *
 * Args:
 *     channel::string
 *         The channel name, for example `test:harness-endpoints`.
 *     payload::unknown
 *         The one argument that the handler takes.
 *
 * Returns:
 *     Promise<any>
 *         What the handler returns.
 */
async function invoke(channel: string, payload: unknown): Promise<any> {
  return page.evaluate(
    ({ ch, data }) => (window as any).electronAPI.invoke(ch, data),
    { ch: channel, data: payload },
  );
}

/**
 * Reads the version that `opencode --version` prints.
 *
 * Returns:
 *     string
 *         The version text, or a text that starts with `not installed` when the command fails.
 */
function openCodeVersion(): string {
  try {
    return execFileSync('opencode', ['--version']).toString().trim();
  } catch (error) {
    return `not installed (${(error as Error).message})`;
  }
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

test('session selection changes the real hook and detach preserves workspace rules', async () => {
  const text = NO_RM_HARNESS.replaceAll('no-rm', 'no-echo').replace('^rm ', '^echo ');
  const name = 'no-echo.harness';
  await fs.writeFile(path.join(workspacePath, name), text);
  const target = { workspacePath, sessionId };
  const change = {
    version: 1,
    revision: randomUUID(),
    mode: 'enforce',
    fileRef: { folder: 'workspace', name },
    sourceDigest: createHash('sha256').update(text).digest('hex'),
    ruleIds: ['no-echo'],
  };
  const channel = 'ai:session-harness';
  expect(await invoke(channel, target)).toMatchObject({ baseLayers: 1, assignment: null });
  // Accept only our two harness dialogs inside the temporary test application.
  await electronApp.evaluate(({ dialog }) => {
    const show = dialog.showMessageBox;
    let left = 2;
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const options = args.at(-1) as { message?: string };
      if (options?.message !== 'Change live harness rules for this session?') return Reflect.apply(show, dialog, args);
      if (!--left) dialog.showMessageBox = show;
      return { response: 1, checkboxChecked: false };
    }) as typeof show;
  });
  const saved = await invoke(channel, { ...target, expected: null, next: change });
  expect((await pre('Bash', { command: 'echo hi' })).hookSpecificOutput.permissionDecisionReason).toContain('no-echo');
  await invoke(channel, { ...target, expected: saved.assignment.revision, next: null });
  expect((await pre('Bash', { command: 'echo hi' }))?.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  expect((await pre('Bash', { command: 'rm -rf build' })).hookSpecificOutput.permissionDecisionReason).toContain(
    'no-rm',
  );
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

test('5 OpenCode: tool.execute.before rejects rm -rf build with no-rm', async () => {
  const { openCodePlugin, openCodeLaunch } = await invoke('test:harness-endpoints', { sessionId, workspacePath });
  const saved = { url: process.env.NIMBALYST_HARNESS_URL, token: process.env.NIMBALYST_HARNESS_TOKEN };
  process.env.NIMBALYST_HARNESS_URL = openCodeLaunch.endpointUrl;
  process.env.NIMBALYST_HARNESS_TOKEN = openCodeLaunch.token;
  try {
    const hooks = await (await import(openCodePlugin)).default({});
    await expect(
      hooks['tool.execute.before']({ tool: 'bash', sessionID: 'ses_e2e', callID: 'k1' }, { args: { command: 'rm -rf build' } }),
    ).rejects.toThrow(/no-rm/);
  } finally {
    if (saved.url === undefined) delete process.env.NIMBALYST_HARNESS_URL; else process.env.NIMBALYST_HARNESS_URL = saved.url;
    if (saved.token === undefined) delete process.env.NIMBALYST_HARNESS_TOKEN; else process.env.NIMBALYST_HARNESS_TOKEN = saved.token;
  }
});

/**
 * Proves that the OpenCode server can read back a session that was made in another folder,
 * with no folder name in the read. The app's session reader makes the same call.
 *
 * Args:
 *     baseUrl::string
 *         The address of the running OpenCode server.
 *     otherFolder::string
 *         A folder that is not the server's own folder.
 *
 * Throws:
 *     Error
 *         When the session is not created, or `session.get` returns no session with that id.
 */
async function expectSessionReadableWithoutDirectory(baseUrl: string, otherFolder: string): Promise<void> {
  const { createOpencodeClient } = await import('@opencode-ai/sdk/client');
  const client = createOpencodeClient({ baseUrl });
  const created = await client.session.create({ query: { directory: otherFolder }, body: { title: 'e2e other folder' } });
  expect(created.data?.id, `session.create returned no id: ${JSON.stringify(created.error)}`).toBeTruthy();
  const id = created.data!.id;
  const got = await client.session.get({ path: { id } });
  expect(got.data?.id, `session.get without directory failed: ${JSON.stringify(got.error)}`).toBe(id);
}

test('6 OpenCode: the real CLI loads the plugin and posts its own process id', async () => {
  const version = openCodeVersion();
  const reason = `case 6 skipped: opencode --version printed "${version}", not 1.19.5`;
  if (version !== '1.19.5') console.log(reason);
  test.skip(version !== '1.19.5', reason);
  test.setTimeout(60_000);
  const { openCodeLaunch } = await invoke('test:harness-endpoints', { sessionId, workspacePath });
  const otherFolder = await fs.mkdtemp(path.join(os.tmpdir(), 'nimbalyst-harness-e2e-other-'));
  const port = 40000 + Math.floor(Math.random() * 20000);
  const child = spawn('opencode', ['serve', '--port', String(port), '--hostname', '127.0.0.1'], {
    cwd: workspacePath,
    env: {
      ...process.env,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugin: [openCodeLaunch.pluginPath] }),
      NIMBALYST_HARNESS_URL: openCodeLaunch.endpointUrl,
      NIMBALYST_HARNESS_TOKEN: openCodeLaunch.token,
    },
  });
  try {
    await expect.poll(async () => (await fetch(`http://127.0.0.1:${port}/global/health`).catch(() => null))?.ok ?? false, { timeout: 30_000 }).toBe(true);
    await expectSessionReadableWithoutDirectory(`http://127.0.0.1:${port}`, otherFolder);
    await expect.poll(async () => (await invoke('test:harness-plugin-loaded', { sessionId, serverPid: child.pid })).loaded, { timeout: 15_000 }).toBe(true);
  } finally {
    child.kill();
    await fs.rm(otherFolder, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('enabled Agent Harness plugin receives the current session toolbar slot', async () => {
  test.skip(!process.env.NIMBALYST_E2E_EXTENSIONS_DIR, 'Requires a temporary directory with the enabled Agent Harness plugin.');
  await openAIChatWithSession(page);
  const chip = page.locator('.session-harness-slot .ah-chat-chip:visible').first();
  await chip.click();
  const menu = page.getByRole('dialog', { name: 'Session harness' });
  await menu.getByLabel('Enforce', { exact: true }).check();
  await expect(menu.getByLabel('no-rm', { exact: true })).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(chip).toBeFocused();
});
