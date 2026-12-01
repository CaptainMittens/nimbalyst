// @vitest-environment node
/**
 * The panel IPC `extension:database:read` runs a named, fixed query bound to
 * the calling window's workspace. It needs `nimbalyst-workspace-history-read`.
 * The broader `nimbalyst-database-read` permission must NOT unlock it, and the
 * workspace comes from the sender window, never from a forged argument.
 *
 * Real extension folders and manifests drive each case. The handler is taken
 * from the real registration. Only the window lookup, the database and the
 * named-query runner are replaced.
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = vi.hoisted(() => new Map<string, (event: unknown, params: any) => Promise<any>>());
const queryReadOnly = vi.hoisted(() => vi.fn());
const runPanelDatabaseQuery = vi.hoisted(() => vi.fn());
const fromWebContents = vi.hoisted(() => vi.fn());

vi.mock('electron', async () => ({
  app: {
    getPath: (await import('../../../../test-stubs/privateUserData')).testApp.getPath,
    getName: vi.fn(() => 'test-app'),
    getVersion: vi.fn(() => '1.0.0'),
    on: vi.fn(),
    once: vi.fn(),
    off: vi.fn(),
    removeListener: vi.fn(),
    whenReady: vi.fn(() => Promise.resolve()),
    quit: vi.fn(),
    isReady: vi.fn(() => true),
  },
  BrowserWindow: { fromWebContents },
  ipcRenderer: { send: vi.fn(), on: vi.fn(), invoke: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

vi.mock('../../utils/ipcRegistry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/ipcRegistry')>();
  return {
    ...actual,
    safeHandle: (channel: string, handler: (event: unknown, params: any) => Promise<any>) => {
      handlers.set(channel, handler);
    },
  };
});

vi.mock('../../database/PGLiteDatabaseWorker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../database/PGLiteDatabaseWorker')>();
  return { ...actual, database: { ...(actual as any).database, queryReadOnly } };
});

vi.mock('../../extensions/panelDatabaseQueries', () => ({ runPanelDatabaseQuery }));

import { getUserExtensionsDirectory, registerExtensionHandlers } from '../ExtensionHandlers';
import { windows, windowStates } from '../../window/windowState';

const READ = 'extension:database:read';
const QUERY = 'extension:database:query';
const fakeWindow = { id: 'fake-window' };
const event = { sender: { id: 'fake-sender' } };

/**
 * Write a minimal panel extension that declares the given catalog permissions.
 *
 * Args:
 *   extensionsDir: The user extensions folder.
 *   extensionId: The folder name and manifest id.
 *   catalog: The catalog permission ids, or null for no `permissions` block.
 *
 * Returns:
 *   The path of the new extension folder.
 */
function writeExtension(extensionsDir: string, extensionId: string, catalog: string[] | null): string {
  const extensionPath = path.join(extensionsDir, extensionId);
  fs.mkdirSync(extensionPath, { recursive: true });
  fs.writeFileSync(
    path.join(extensionPath, 'manifest.json'),
    JSON.stringify({
      id: extensionId,
      name: extensionId,
      version: '0.1.0',
      main: 'dist/index.mjs',
      apiVersion: '1.0.0',
      ...(catalog ? { permissions: { catalog } } : {}),
    }),
    'utf-8',
  );
  return extensionPath;
}

describe('extension:database:read permission and workspace scope', () => {
  const createdDirs: string[] = [];

  beforeAll(async () => {
    const extensionsDir = await getUserExtensionsDirectory();
    createdDirs.push(
      writeExtension(extensionsDir, 'nim-read-history', ['nimbalyst-workspace-history-read']),
      writeExtension(extensionsDir, 'nim-read-dbonly', ['nimbalyst-database-read']),
      writeExtension(extensionsDir, 'nim-read-none', null),
    );
    registerExtensionHandlers();
  });

  afterAll(() => {
    for (const dir of createdDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    queryReadOnly.mockReset();
    runPanelDatabaseQuery.mockReset();
    runPanelDatabaseQuery.mockResolvedValue([{ id: 'row-1' }]);
    fromWebContents.mockReset();
    fromWebContents.mockReturnValue(fakeWindow);
    windows.clear();
    windowStates.clear();
    windows.set(1, fakeWindow as any);
    windowStates.set(1, {
      mode: 'workspace',
      workspacePath: '/ws/a',
      additionalWorkspacePaths: ['/ws/b'],
      activeWorkspacePath: '/ws/a',
    } as any);
  });

  afterAll(() => {
    windows.clear();
    windowStates.clear();
  });

  it('runs the named query for an extension with workspace-history-read, in the window workspace', async () => {
    const result = await handlers.get(READ)!(event, {
      extensionId: 'nim-read-history',
      name: 'listSessions',
      args: { limit: 5 },
      workspacePath: '/ws/b',
    });
    expect(result).toEqual({ rows: [{ id: 'row-1' }] });
    expect(runPanelDatabaseQuery).toHaveBeenCalledTimes(1);
    expect(runPanelDatabaseQuery).toHaveBeenCalledWith(
      expect.anything(),
      'listSessions',
      { limit: 5 },
      '/ws/b',
    );
  });

  it('refuses an extension that only holds nimbalyst-database-read', async () => {
    await expect(
      handlers.get(READ)!(event, { extensionId: 'nim-read-dbonly', name: 'listSessions', workspacePath: '/ws/a' }),
    ).rejects.toThrow(/nimbalyst-workspace-history-read/);
    expect(runPanelDatabaseQuery).not.toHaveBeenCalled();
  });

  it('refuses an extension with no catalog', async () => {
    await expect(
      handlers.get(READ)!(event, { extensionId: 'nim-read-none', name: 'listSessions', workspacePath: '/ws/a' }),
    ).rejects.toThrow(/nimbalyst-workspace-history-read/);
    expect(runPanelDatabaseQuery).not.toHaveBeenCalled();
  });

  it('keeps the old free-SQL channel closed to workspace-history-read (both directions)', async () => {
    await expect(
      handlers.get(QUERY)!(event, { extensionId: 'nim-read-history', sql: 'SELECT 1' }),
    ).rejects.toThrow(/nimbalyst-database-read/);
    expect(queryReadOnly).not.toHaveBeenCalled();
  });

  it('throws when the sender has no window, and runs no query', async () => {
    fromWebContents.mockReturnValue(null);
    await expect(
      handlers.get(READ)!(event, { extensionId: 'nim-read-history', name: 'listSessions', workspacePath: '/ws/a' }),
    ).rejects.toThrow(/window/);
    expect(runPanelDatabaseQuery).not.toHaveBeenCalled();
  });

  it('throws when workspacePath is not one of the window projects, and runs no query', async () => {
    await expect(
      handlers.get(READ)!(event, { extensionId: 'nim-read-history', name: 'listSessions', workspacePath: '/ws/other' }),
    ).rejects.toThrow(/workspace/);
    expect(runPanelDatabaseQuery).not.toHaveBeenCalled();
  });

  it.each([
    ['extensionId', { name: 'listSessions', workspacePath: '/ws/a' }],
    ['name', { extensionId: 'nim-read-history', workspacePath: '/ws/a' }],
    ['workspacePath', { extensionId: 'nim-read-history', name: 'listSessions' }],
  ])('throws when %s is missing', async (field, params) => {
    await expect(handlers.get(READ)!(event, params)).rejects.toThrow(
      new RegExp(`extension:database:read requires .*${field}`),
    );
    expect(runPanelDatabaseQuery).not.toHaveBeenCalled();
  });
});
