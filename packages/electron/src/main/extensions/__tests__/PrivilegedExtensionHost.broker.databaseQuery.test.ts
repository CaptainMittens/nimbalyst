// @vitest-environment node
/**
 * Broker test for the `databaseQuery` method.
 *
 * It drives the real `handleBrokerRequest`, the real permission gate and the
 * real dispatch. Only two things are fake: the grant lookup and the database.
 * The tests check these rules:
 *   - no `nimbalyst-workspace-history-read` grant means no database call;
 *   - the wider `nimbalyst-database-read` grant alone does not unlock this path;
 *   - the workspace in the SQL comes from the host, never from the payload;
 *   - a grant that is taken back stops the next call;
 *   - bad arguments come back as a broker error;
 *   - one module runs one query at a time, and a second call gets a busy error;
 *   - a finished or failed query frees the module, and other modules never wait.
 *
 * Run from the worktree root:
 *   nim-gate npx vitest --run packages/electron/src/main/extensions/__tests__/PrivilegedExtensionHost.broker.databaseQuery.test.ts
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The host imports Electron code at load time. This stub lets the real host
// code load. It is the same stub as in PrivilegedExtensionHost.broker.logRaw.test.ts.
vi.mock('electron', async () => {
  const noop = () => {};
  return {
    app: {
      on: vi.fn(),
      once: vi.fn(),
      whenReady: vi.fn(() => Promise.resolve()),
      getPath: (await import('../../../../test-stubs/privateUserData')).testApp.getPath,
      getName: vi.fn(() => 'test-app'),
      getVersion: vi.fn(() => '1.0.0'),
      setName: vi.fn(),
      setPath: vi.fn(),
      quit: vi.fn(),
      requestSingleInstanceLock: vi.fn(() => true),
      commandLine: { appendSwitch: vi.fn() },
    },
    BrowserWindow: class FakeBrowserWindow {
      static fromWebContents = vi.fn(() => null);
      static getFocusedWindow = vi.fn(() => null);
      static getAllWindows = vi.fn(() => []);
      on = noop;
    },
    ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
    ipcRenderer: { send: vi.fn(), on: vi.fn(), invoke: vi.fn() },
    dialog: { showMessageBox: vi.fn(), showOpenDialog: vi.fn() },
    screen: { getPrimaryDisplay: vi.fn(() => ({ workAreaSize: { width: 1920, height: 1080 } })), on: vi.fn() },
    nativeTheme: { on: vi.fn(), shouldUseDarkColors: false },
    nativeImage: { createFromPath: vi.fn(() => ({})), createEmpty: vi.fn(() => ({})) },
    Menu: class FakeMenu { static setApplicationMenu = vi.fn(); static buildFromTemplate = vi.fn(); },
    shell: { openExternal: vi.fn() },
    utilityProcess: { fork: vi.fn() },
  };
});

// Only the grant lookup is fake. The gate logic stays real.
vi.mock('../permissionGrantStore', async (orig) => {
  const actual = await orig<typeof import('../permissionGrantStore')>();
  return { ...actual, isPermissionGranted: vi.fn() };
});

// The fake database returns no rows. The tests read the arguments it received.
vi.mock('../../database/PGLiteDatabaseWorker', () => ({
  database: { queryReadOnly: vi.fn(async () => ({ rows: [] })) },
}));

import { PrivilegedExtensionHost } from '../PrivilegedExtensionHost';
import { isPermissionGranted } from '../permissionGrantStore';
import { database } from '../../database/PGLiteDatabaseWorker';

const grant = isPermissionGranted as unknown as ReturnType<typeof vi.fn>;
const queryReadOnly = database.queryReadOnly as unknown as ReturnType<typeof vi.fn>;

/** The workspace the host binds for the module. The tests expect it in the SQL parameters. */
const BOUND_WORKSPACE = '/bound-ws';

const SESSIONS = { name: 'sessions', args: { updatedSince: '2026-11-15T00:00:00Z' } };

describe('PrivilegedExtensionHost broker databaseQuery', () => {
  let host: PrivilegedExtensionHost;
  let sent: Array<Record<string, unknown>>;

  const ctx = {
    extensionId: 'evolution',
    moduleId: 'collector',
    workspacePath: BOUND_WORKSPACE,
    grantedPermissions: ['nimbalyst-workspace-history-read'],
    entryFilePath: '/x/entry.js',
    extensionPath: '/x',
  } as const;

  /** Build the module record the host keeps. `send` collects every reply. */
  function makeManaged(send: (m: unknown) => void) {
    return {
      args: {
        extensionId: 'evolution',
        extensionName: 'Evolution',
        extensionPath: '/x',
        module: { id: 'collector' },
        workspacePath: BOUND_WORKSPACE,
      },
      state: { status: 'running', startedAt: 0, methods: [] },
      grantedPermissions: ['nimbalyst-workspace-history-read'],
      runtime: { send, kill: async () => {}, isAlive: () => true },
      pending: new Map(),
      nextRpcId: 1,
    } as unknown as Parameters<any>[0];
  }

  /** Send one broker request through the real host and return the one reply. */
  async function sendBroker(method: string, payload: unknown): Promise<Record<string, unknown>> {
    sent.length = 0;
    const managed = makeManaged((m) => sent.push(m as Record<string, unknown>));
    await (host as unknown as {
      handleBrokerRequest: (m: unknown, c: unknown, r: string, method: string, p: unknown, l: string) => Promise<void>;
    }).handleBrokerRequest(managed, ctx, 'req-1', method, payload, 'test');
    expect(sent).toHaveLength(1);
    return sent[0];
  }

  beforeEach(() => {
    // Reset the grant and database fakes, so no call sequence leaks between tests.
    grant.mockReset();
    queryReadOnly.mockReset();
    queryReadOnly.mockImplementation(async () => ({ rows: [] }));
    sent = [];
    host = new PrivilegedExtensionHost();
  });

  it('denies databaseQuery without nimbalyst-workspace-history-read and never touches the database', async () => {
    grant.mockReturnValue(false);
    const reply = await sendBroker('databaseQuery', SESSIONS);
    expect(reply.kind).toBe('broker-error');
    expect(queryReadOnly).not.toHaveBeenCalled();
  });

  it('denies a module that holds only nimbalyst-database-read and never touches the database', async () => {
    // The grant lookup answers per permission id, like the real store.
    grant.mockImplementation((_ext: string, _mod: string, id: string) => id === 'nimbalyst-database-read');
    const reply = await sendBroker('databaseQuery', SESSIONS);
    expect(reply.kind).toBe('broker-error');
    expect(queryReadOnly).not.toHaveBeenCalled();
  });

  it('allows a module that holds only nimbalyst-workspace-history-read', async () => {
    grant.mockImplementation((_ext: string, _mod: string, id: string) => id === 'nimbalyst-workspace-history-read');
    const reply = await sendBroker('databaseQuery', SESSIONS);
    expect(reply.kind).toBe('broker-response');
    expect(queryReadOnly).toHaveBeenCalledTimes(1);
  });

  it('runs with the grant and binds the runtime workspace, not a payload value', async () => {
    grant.mockReturnValue(true);
    const reply = await sendBroker('databaseQuery', { ...SESSIONS, workspacePath: '/other' });
    expect(reply.kind).toBe('broker-response');
    expect(queryReadOnly.mock.calls[0][1][0]).toBe(BOUND_WORKSPACE);
    expect(queryReadOnly.mock.calls[0][2]).toBe(5000);
  });

  it('denies the next call after the grant is taken back', async () => {
    grant.mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect((await sendBroker('databaseQuery', SESSIONS)).kind).toBe('broker-response');
    expect((await sendBroker('databaseQuery', SESSIONS)).kind).toBe('broker-error');
  });

  it('returns a broker-error for bad args', async () => {
    grant.mockReturnValue(true);
    const reply = await sendBroker('databaseQuery', { name: 'sessions', args: { sql: 'DROP TABLE ai_sessions' } });
    expect(reply).toMatchObject({
      kind: 'broker-error',
      error: { message: expect.stringMatching(/^databaseQuery: /) },
    });
  });

  describe('one query at a time per module', () => {
    const BUSY = { kind: 'broker-error', error: { message: 'databaseQuery: busy, try again' } };

    /**
     * Start one broker request and do not wait for it. The reply list is its own,
     * so two requests that run at the same time do not mix their replies.
     */
    function startBroker(overrides: Partial<Record<'moduleId' | 'workspacePath', string>> = {}) {
      const replies: Array<Record<string, unknown>> = [];
      const managed = makeManaged((m) => replies.push(m as Record<string, unknown>));
      const done = (host as unknown as {
        handleBrokerRequest: (m: unknown, c: unknown, r: string, method: string, p: unknown, l: string) => Promise<void>;
      }).handleBrokerRequest(managed, { ...ctx, ...overrides }, 'req-x', 'databaseQuery', SESSIONS, 'test');
      return { replies, done };
    }

    /** Make the next database call wait until the test calls the returned `finish`. */
    function holdNextQuery() {
      let finish!: () => void;
      let fail!: (error: Error) => void;
      queryReadOnly.mockImplementationOnce(
        () => new Promise((resolve, reject) => {
          finish = () => resolve({ rows: [] });
          fail = reject;
        })
      );
      return { finish: () => finish(), fail: (e: Error) => fail(e) };
    }

    it('refuses a second call while the first one runs, and calls the database once', async () => {
      grant.mockReturnValue(true);
      const held = holdNextQuery();
      const first = startBroker();
      await vi.waitFor(() => expect(queryReadOnly).toHaveBeenCalledTimes(1));

      const second = startBroker();
      await second.done;
      expect(second.replies).toHaveLength(1);
      expect(second.replies[0]).toMatchObject(BUSY);
      expect(queryReadOnly).toHaveBeenCalledTimes(1);

      held.finish();
      await first.done;
      expect(first.replies[0]).toMatchObject({ kind: 'broker-response' });
    });

    it('runs a new call after the first one finishes', async () => {
      grant.mockReturnValue(true);
      const held = holdNextQuery();
      const first = startBroker();
      await vi.waitFor(() => expect(queryReadOnly).toHaveBeenCalledTimes(1));
      held.finish();
      await first.done;

      const next = startBroker();
      await next.done;
      expect(next.replies[0]).toMatchObject({ kind: 'broker-response' });
      expect(queryReadOnly).toHaveBeenCalledTimes(2);
    });

    it('frees the lock after a query that fails', async () => {
      grant.mockReturnValue(true);
      const held = holdNextQuery();
      const first = startBroker();
      await vi.waitFor(() => expect(queryReadOnly).toHaveBeenCalledTimes(1));
      held.fail(new Error('disk gone'));
      await first.done;
      expect(first.replies[0]).toMatchObject({ kind: 'broker-error' });

      const next = startBroker();
      await next.done;
      expect(next.replies[0]).toMatchObject({ kind: 'broker-response' });
    });

    it('does not let one module block another module', async () => {
      grant.mockReturnValue(true);
      const held = holdNextQuery();
      const first = startBroker();
      await vi.waitFor(() => expect(queryReadOnly).toHaveBeenCalledTimes(1));

      const otherModule = startBroker({ moduleId: 'other-module' });
      await otherModule.done;
      expect(otherModule.replies[0]).toMatchObject({ kind: 'broker-response' });

      const otherWorkspace = startBroker({ workspacePath: '/another-ws' });
      await otherWorkspace.done;
      expect(otherWorkspace.replies[0]).toMatchObject({ kind: 'broker-response' });

      held.finish();
      await first.done;
    });
  });
});
