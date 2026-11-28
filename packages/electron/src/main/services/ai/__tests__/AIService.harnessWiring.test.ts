// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The AIService constructor builds the harness gate, loads the shell parser and starts the
 * file watch. These tests build a real AIService and read what it handed to each piece:
 * the gate it set, the deps of that gate and the deps of the file watch.
 *
 * Real here: the HarnessGate, the session reader (`getSessionHarness`, over a fake session
 * store) and `knownFileWrites`. Faked: the watch itself, the stop module, the transcript
 * repository, the settings store and every heavy module that the constructor only touches.
 */

const mocks = vi.hoisted(() => ({
  created: [] as Array<{ content: string }>,
  windows: [] as unknown[],
  isSessionActive: vi.fn((_id: string) => false),
  watch: { add: vi.fn(), stop: vi.fn() },
  startHarnessFileWatch: vi.fn(),
  setHarnessGate: vi.fn(),
  initShellParser: vi.fn(),
  stopSessionByHarness: vi.fn(async () => {}),
  getWorkspaceHarnessDefaultPath: vi.fn(),
  getSessionRecord: vi.fn(),
  shellParserWasmPaths: vi.fn(() => ({ coreWasm: '/p/core.wasm', bashWasm: '/p/bash.wasm' })),
}));

// Import-cost trims, copied from AIService.harnessAsk.test.ts.
vi.mock('electron', async () => ({
  app: (await import('../../../../../test-stubs/privateUserData')).testApp,
  BrowserWindow: { getAllWindows: () => mocks.windows },
  ipcMain: { on: vi.fn(), handle: vi.fn(), listenerCount: () => 0, emit: vi.fn() },
}));
vi.mock('../../../utils/ipcRegistry', () => ({
  safeHandle: () => {},
  safeOn: () => {},
  safeOnce: () => {},
  removeHandler: () => {},
  removeAllListeners: () => {},
  isHandlerRegistered: () => false,
}));
vi.mock('@nimbalyst/runtime/ai/server', () => ({
  AIProvider: class {},
  GeminiAntigravityProvider: class {},
  OpenAICodexProvider: class {},
  ModelRegistry: {},
  ProviderFactory: { getProvider: vi.fn() },
  SessionManager: class {
    cleanupAllSessions() {
      return 0;
    }
  },
  ClaudeCodeProvider: {
    setCustomClaudeCodePathLoader: vi.fn(),
    setPromptSuggestionsEnabledLoader: vi.fn(),
    setClaudeInChromeEnabledLoader: vi.fn(),
  },
  OpenCodeProvider: {},
  isAskUserQuestionProvider: () => false,
}));
vi.mock('../../../utils/logger', () => ({ logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } } }));
vi.mock('../../../utils/privateSettingsStore', () => ({ default: class {
  get(_key: string, fallback?: unknown) { return fallback; }
  set() {}
} }));
vi.mock('../../../window/WindowManager', () => ({ getWindowId: () => undefined }));
vi.mock('../../TerminalSessionManager', () => ({ getTerminalSessionManager: () => undefined }));
vi.mock('../../../mcp/tools/backendToolHandler', () => ({ handleBackendTool: () => undefined }));
vi.mock('../../SyncManager', () => ({ getSyncProvider: () => ({ pushChange: vi.fn() }) }));
vi.mock('../../../tray/TrayManager', () => ({ TrayManager: { getInstance: () => ({ onPromptResolved: vi.fn() }) } }));

// What the constructor touches besides the harness wiring. None of it is under test.
vi.mock('../../analytics/AnalyticsService', () => ({ AnalyticsService: { getInstance: () => ({}) } }));
vi.mock('../../SettingsService', () => ({ getSettingsService: () => ({}) }));
vi.mock('../providerSettingsCacheInvalidation', () => ({ subscribeProviderSettingsInvalidation: vi.fn() }));
vi.mock('../mobileSettingsSync', () => ({ scheduleMobileSettingsSync: vi.fn() }));
vi.mock('../MessageStreamingHandler', () => ({ MessageStreamingHandler: class {} }));
vi.mock('../MobileSyncHandler', () => ({ MobileSyncHandler: class { initialize = async () => {}; } }));
vi.mock('../tools', () => ({ ToolExecutor: class {}, toolRegistry: { register: vi.fn() }, BUILT_IN_TOOLS: [] }));
vi.mock('../../../database/PGLiteDatabaseWorker', () => ({ database: {} }));
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({
  getSessionStateManager: () => ({ setDatabase: vi.fn(), isSessionActive: mocks.isSessionActive }),
}));

// The pieces the harness wiring reads.
vi.mock('../harnessFileWatch', () => ({ startHarnessFileWatch: mocks.startHarnessFileWatch }));
vi.mock('../harnessStop', () => ({
  isHarnessStopped: () => false,
  hydrateStoppedFlag: vi.fn(),
  stopSessionByHarness: mocks.stopSessionByHarness,
}));
vi.mock('../harnessProtectedPaths', () => ({
  getFixedProtectedPaths: () => ['/fixed/protected'],
  shellParserWasmPaths: mocks.shellParserWasmPaths,
}));
vi.mock('../../../utils/store', () => ({
  getAIProviderOverrides: vi.fn(),
  getDefaultEffortLevel: vi.fn(),
  getDefaultThinkingMode: vi.fn(),
  getWorkspaceHarnessDefaultPath: mocks.getWorkspaceHarnessDefaultPath,
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: mocks.getSessionRecord, updateMetadata: vi.fn() },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AgentMessagesRepository', () => ({
  AgentMessagesRepository: { create: async (row: { content: string }) => { mocks.created.push(row); } },
}));
vi.mock('@nimbalyst/extension-sdk/harness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nimbalyst/extension-sdk/harness')>()),
  initShellParser: mocks.initShellParser,
}));
vi.mock('@nimbalyst/runtime/ai/server/harness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nimbalyst/runtime/ai/server/harness')>()),
  setHarnessGate: mocks.setHarnessGate,
}));

import { HarnessGate, type HarnessGateDeps, type HarnessInput } from '@nimbalyst/runtime/ai/server/harness';
import { setSessionStore } from '@nimbalyst/runtime/ai/adapters/sessionStore';
import type { HarnessFileWatchDeps } from '../harnessFileWatch';
import { markKnownFileWrite } from '../../../file/knownFileWrites';
import { AIService } from '../AIService';
import { stopSessionByHarness } from '../harnessStop';
import { initShellParser } from '@nimbalyst/extension-sdk/harness';
import { setHarnessGate } from '@nimbalyst/runtime/ai/server/harness';

const VALID_HARNESS = [
  'harness: demo', 'version: 1', 'rules:', '  - id: r1', '    when: before-tool', '    if:',
  "      command: '^rm '", '    then: deny', '    strength: wall', '    reason: no', '',
].join('\n');

const layer = (path: string, text = VALID_HARNESS) => ({ source: 'session' as const, path, sha256: path, text });

const CALL: HarnessInput = { sessionId: 'broken', provider: 'claude-code', toolName: 'Read', toolInput: { file_path: '/w/a.ts' }, cwd: '/w' };

let tempDir: string;
let defaultFile: string;
const sessions: Record<string, unknown> = {};

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ai-service-harness-wiring-'));
  defaultFile = join(tempDir, 'default.harness');
  writeFileSync(defaultFile, VALID_HARNESS);
});
afterAll(() => rmSync(tempDir, { recursive: true, force: true }));

/** Builds a real AIService and returns the gate and the two deps objects it handed out. */
function build() {
  const proto = AIService.prototype as unknown as { setupIpcHandlers: () => void };
  vi.spyOn(proto, 'setupIpcHandlers').mockImplementation(() => {});
  new AIService({} as never);
  const gate = vi.mocked(setHarnessGate).mock.calls.at(-1)![0] as HarnessGate;
  return { gate };
}

let gate: HarnessGate;
const deps = () => (gate as unknown as { deps: HarnessGateDeps }).deps;
const watchDeps = () => mocks.startHarnessFileWatch.mock.calls.at(-1)![0] as HarnessFileWatchDeps;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.created.length = 0;
  mocks.windows = [];
  mocks.isSessionActive.mockReturnValue(false);
  mocks.startHarnessFileWatch.mockReturnValue(mocks.watch);
  mocks.initShellParser.mockResolvedValue(undefined);
  mocks.getWorkspaceHarnessDefaultPath.mockReturnValue(defaultFile);
  mocks.getSessionRecord.mockResolvedValue({ id: 's1', workspacePath: '/w' });
  Object.assign(sessions, {
    s1: { id: 's1', workspacePath: '/w', metadata: {} },
    s2: { id: 's2', workspacePath: '/w', metadata: { harness: { layers: [layer('/w/a.harness'), layer('/w/b.harness')] } } },
    broken: { id: 'broken', workspacePath: '/w', metadata: { harness: { layers: [layer('/w/bad.harness', 'harness: [unclosed')] } } },
  });
  setSessionStore({ get: async (id: string) => sessions[id] ?? null } as never);
  ({ gate } = build());
});

describe('AIService harness wiring', () => {
  it('a stack that does not compile calls stopSessionByHarness once', async () => {
    await gate.decide(CALL);
    expect(stopSessionByHarness).toHaveBeenCalledTimes(1);
  });

  it('a session with no metadata.harness and a workspace default gets that default', async () => {
    expect((await deps().getStack('s1')).layers).toHaveLength(1);
  });

  it('setHarnessGate gets the gate', () => {
    expect(setHarnessGate).toHaveBeenCalledWith(expect.any(HarnessGate));
  });

  it('initShellParser is called once with the two wasm paths', () => {
    expect(initShellParser).toHaveBeenCalledOnce();
    expect(initShellParser).toHaveBeenCalledWith(mocks.shellParserWasmPaths());
  });

  it('a warn and a log result create rows with level warning and log', async () => {
    await deps().writeRow('s1', 'warn', 'x');
    await deps().writeRow('s1', 'log', 'y');
    expect(mocks.created.map((row) => JSON.parse(row.content).level)).toEqual(['warning', 'log']);
  });

  it('the first read of a stack adds each layer path to the watch once; the second adds none', async () => {
    await deps().getStack('s2');
    await deps().getStack('s2');
    expect(mocks.watch.add.mock.calls.map((call) => call[0])).toEqual(['/w/a.harness', '/w/b.harness']);
  });

  it('getRunningHarnessedSessionIds lists only harnessed sessions that isSessionActive reports active', async () => {
    await deps().getStack('s1');
    await deps().getStack('s2');
    mocks.isSessionActive.mockImplementation((id: string) => id === 's1');
    expect(watchDeps().getRunningHarnessedSessionIds()).toEqual(['s1']);
  });

  it('getWorkspaceDefaultHarnessPath(sessionId) returns the accessor value for that session workspace', async () => {
    mocks.getWorkspaceHarnessDefaultPath.mockReturnValue('/w/default.harness');
    expect(await deps().getWorkspaceDefaultHarnessPath('s1')).toBe('/w/default.harness');
    expect(mocks.getWorkspaceHarnessDefaultPath).toHaveBeenCalledWith('/w');
  });

  it('notifyHuman sends ai:harness-file-changed with the text to each open window and skips a destroyed one', () => {
    const openWin = { isDestroyed: () => false, webContents: { send: vi.fn() } };
    const deadWin = { isDestroyed: () => true, webContents: { send: vi.fn() } };
    mocks.windows = [openWin, deadWin];
    watchDeps().notifyHuman('x');
    expect(openWin.webContents.send).toHaveBeenCalledWith('ai:harness-file-changed', { text: 'x' });
    expect(deadWin.webContents.send).not.toHaveBeenCalled();
  });

  it('a decide started before the parser promise resolves does not finish until it resolves', async () => {
    let release!: () => void;
    mocks.initShellParser.mockReturnValue(new Promise<void>((resolve) => { release = resolve; }));
    const { gate: slowGate } = build();

    let finished = false;
    const decision = slowGate.decide({ ...CALL, sessionId: 's1' }).then((result) => {
      finished = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(finished).toBe(false);

    release();
    expect((await decision).kind).toBe('no-decision');
    expect(finished).toBe(true);
  });

  it('isEditorSave is true for a file the editor just saved with the same text, and false for other text', () => {
    const file = join(tempDir, 'saved.harness');
    writeFileSync(file, 'text');
    markKnownFileWrite(file, 'text');
    expect(watchDeps().isEditorSave(file)).toBe(true);

    writeFileSync(file, 'other text');
    expect(watchDeps().isEditorSave(file)).toBe(false);
    expect(watchDeps().isEditorSave(join(tempDir, 'missing.harness'))).toBe(false);
  });
});
