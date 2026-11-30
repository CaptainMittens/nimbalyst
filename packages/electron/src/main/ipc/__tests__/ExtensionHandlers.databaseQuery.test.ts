// @vitest-environment node
/**
 * The panel IPC `extension:database:query` runs caller-written SQL with no
 * workspace filter, so it can read every workspace. It keeps its upstream
 * rule: it needs `nimbalyst-database-read`. The narrower permission that the
 * backend module path uses (`nimbalyst-workspace-history-read`: four fixed
 * queries, bound to the module's own workspace) must not unlock it.
 *
 * Real extension folders and manifests drive each case. The handler is taken
 * from the real registration; only the database call is replaced.
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = vi.hoisted(() => new Map<string, (event: unknown, params: any) => Promise<any>>());
const queryReadOnly = vi.hoisted(() => vi.fn());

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

import { getUserExtensionsDirectory, registerExtensionHandlers } from '../ExtensionHandlers';

const CHANNEL = 'extension:database:query';

/** Write a minimal panel extension that declares the given catalog permissions. */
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

describe('extension:database:query permission scope', () => {
  const createdDirs: string[] = [];

  beforeAll(async () => {
    const extensionsDir = await getUserExtensionsDirectory();
    createdDirs.push(
      writeExtension(extensionsDir, 'nim-db-read-only', ['nimbalyst-database-read']),
      writeExtension(extensionsDir, 'nim-history-only', ['nimbalyst-workspace-history-read']),
      writeExtension(extensionsDir, 'nim-db-none', null),
    );
    registerExtensionHandlers();
  });

  afterAll(() => {
    for (const dir of createdDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    queryReadOnly.mockReset();
    queryReadOnly.mockResolvedValue({ rows: [{ id: 'row-1' }] });
  });

  it('runs free SQL for an extension that declares nimbalyst-database-read (upstream behaviour)', async () => {
    const handler = handlers.get(CHANNEL)!;
    const result = await handler(
      {},
      { extensionId: 'nim-db-read-only', sql: 'SELECT id FROM ai_sessions WHERE id = $1', params: ['a'] },
    );
    expect(result).toEqual({ rows: [{ id: 'row-1' }] });
    expect(queryReadOnly).toHaveBeenCalledWith('SELECT id FROM ai_sessions WHERE id = $1', ['a']);
  });

  it('refuses free SQL for an extension that only holds nimbalyst-workspace-history-read', async () => {
    const handler = handlers.get(CHANNEL)!;
    await expect(
      handler({}, { extensionId: 'nim-history-only', sql: 'SELECT * FROM ai_sessions' }),
    ).rejects.toThrow(/nimbalyst-database-read/);
    expect(queryReadOnly).not.toHaveBeenCalled();
  });

  it('refuses free SQL for an extension with no catalog', async () => {
    const handler = handlers.get(CHANNEL)!;
    await expect(
      handler({}, { extensionId: 'nim-db-none', sql: 'SELECT 1' }),
    ).rejects.toThrow(/nimbalyst-database-read/);
    expect(queryReadOnly).not.toHaveBeenCalled();
  });
});
