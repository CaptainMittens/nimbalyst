// @vitest-environment node

/**
 * The stop and resume SQL against both real backends: an in-memory PGLite and the
 * real better-sqlite3 database (through the dialect translator). `data->'key'` is an
 * object on PGLite and text on SQLite, so the read path runs on both too. The fake-db
 * tests in harnessStop.test.ts cannot show that the statements run and merge.
 */

import { PGlite } from '@electric-sql/pglite';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Db = { query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> };

const hoisted = vi.hoisted(() => ({
  db: null as null | { query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> },
  readSession: null as null | ((id: string) => Promise<unknown>),
}));

vi.mock('electron', async () => ({
  app: {
    getPath: (await import('../../../../../test-stubs/privateUserData')).testApp.getPath,
    getName: vi.fn(() => 'test-app'),
    getVersion: vi.fn(() => '1.0.0'),
    on: vi.fn(),
  },
}));
vi.mock('../sessionHostAttribution', () => ({ getLocalHostDeviceId: () => 'desktop' }));
vi.mock('../../../database/PGLiteDatabaseWorker', () => ({
  database: { query: (sql: string, params?: any[]) => hoisted.db!.query(sql, params) },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: (id: string) => hoisted.readSession!(id), getStore: vi.fn(), updateMetadata: vi.fn() },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AgentMessagesRepository', () => ({
  AgentMessagesRepository: { create: vi.fn(async () => {}) },
}));
vi.mock('@nimbalyst/runtime/ai/server/harness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nimbalyst/runtime/ai/server/harness')>()),
  getSessionHarness: vi.fn(),
}));
vi.mock('../../RepositoryManager', () => ({
  getQueuedPromptsStore: () => ({ failAllPendingForSession: async () => 0 }),
}));

import { writeSessionStack } from '../sessionHarnessStorage';
import { SQLiteDatabase } from '../../../database/sqlite/SQLiteDatabase';
import { createPGLiteSessionStore } from '../../PGLiteSessionStore';
import {
  clearHarnessStoppedFlag, hydrateStoppedFlag, isHarnessStopped, resumeSessionByHarness,
  setHarnessInterrupter, stopSessionByHarness,
} from '../harnessStop';

const STACK = { layers: [{ source: 'workspace', path: '/p/a.harness', sha256: 'aa', text: 'one' }] };

describe.each(['pglite', 'sqlite'] as const)('harness stop SQL on %s', (backend) => {
  let db: Db;
  let close: () => Promise<void>;
  let dir = '';
  let sqlite: SQLiteDatabase | null = null;

  beforeAll(async () => {
    if (backend === 'pglite') {
      const pg = new PGlite();
      await pg.exec(`CREATE TABLE ai_sessions(id TEXT PRIMARY KEY, provider TEXT, metadata JSONB)`);
      db = { query: (sql, params) => pg.query(sql, params) as Promise<{ rows: any[] }> };
      hoisted.readSession = async (id) => (await pg.query<any>('SELECT provider, metadata FROM ai_sessions WHERE id = $1', [id])).rows[0] ?? null;
      close = () => pg.close();
    } else {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-harness-stop-'));
      sqlite = new SQLiteDatabase({
        dbDir: dir,
        schemaDir: path.resolve(__dirname, '..', '..', '..', 'database', 'sqlite', 'schemas'),
        slowQueryThresholdMs: 1000,
        sampleRate: 0,
      });
      await sqlite.initialize();
      db = sqlite as unknown as Db;
      const store = createPGLiteSessionStore(sqlite);
      hoisted.readSession = (id) => store.get(id);
      close = () => sqlite!.close();
    }
    hoisted.db = db;
  });

  afterAll(async () => {
    await close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function insert(id: string, metadata: object) {
    await db.query('DELETE FROM ai_sessions WHERE id = $1', [id]);
    const columns = backend === 'pglite' ? '(id, provider, metadata)' : '(id, provider, workspace_id, metadata)';
    const values = backend === 'pglite' ? "($1, 'claude-code', $2)" : "($1, 'claude-code', '/p', $2)";
    await db.query(`INSERT INTO ai_sessions ${columns} VALUES ${values}`, [id, JSON.stringify(metadata)]);
  }

  async function rawMetadata(id: string): Promise<Record<string, any>> {
    const { rows } = await db.query('SELECT metadata FROM ai_sessions WHERE id = $1', [id]);
    return typeof rows[0].metadata === 'string' ? JSON.parse(rows[0].metadata) : rows[0].metadata;
  }

  beforeEach(() => {
    clearHarnessStoppedFlag('h1');
    setHarnessInterrupter(async () => ({ success: true }));
  });

  it('replaces only the protected harness key of the requested session', async () => {
    await insert('h1', { keep: 1, stoppedBy: { reason: 'paused' } });
    await writeSessionStack('h1',{ layers: [] });
    expect(await rawMetadata('h1')).toEqual({ keep: 1, stoppedBy: { reason: 'paused' }, harness: { layers: [] } });
    await expect(writeSessionStack('absent', { layers: [] })).rejects.toThrow();
  });

  it('stop writes metadata.stoppedBy and keeps every other key', async () => {
    await insert('h1', { harness: STACK, keep: 1 });
    await stopSessionByHarness('h1', 'because');
    expect(await rawMetadata('h1')).toMatchObject({
      harness: STACK, keep: 1, stoppedBy: { by: 'harness', reason: 'because', at: expect.any(Number) },
    });
  });

  it('resume removes stoppedBy only', async () => {
    await insert('h1', { harness: STACK, keep: 1 });
    await stopSessionByHarness('h1', 'because');
    await resumeSessionByHarness('h1');
    const metadata = await rawMetadata('h1');
    expect(metadata).toEqual({ harness: STACK, keep: 1 });
    expect(isHarnessStopped('h1')).toBe(false);
  });

  it('resume works on a row whose metadata is empty or has no stoppedBy', async () => {
    await insert('h1', {});
    await resumeSessionByHarness('h1');
    expect(await rawMetadata('h1')).toEqual({});
  });

  it('hydrate sets the flag from the stored stoppedBy after the flag is gone', async () => {
    await insert('h1', {});
    await stopSessionByHarness('h1', 'because');
    clearHarnessStoppedFlag('h1');
    expect(isHarnessStopped('h1')).toBe(false);
    await hydrateStoppedFlag('h1');
    expect(isHarnessStopped('h1')).toBe(true);
  });

  it('stop on an unknown session throws and leaves no flag', async () => {
    await expect(stopSessionByHarness('missing', 'r')).rejects.toThrow(/Session not found/);
    expect(isHarnessStopped('missing')).toBe(false);
  });

  // The store drops stoppedBy from every ordinary write, so only this module sets or clears it.
  // The real store runs on SQLite only here; PGLite has no full-schema fixture in this repo.
  if (backend === 'sqlite') it('a later updateMetadata call leaves stoppedBy in place', async () => {
    await insert('h1', { harness: STACK });
    await stopSessionByHarness('h1', 'because');
    const store = createPGLiteSessionStore(sqlite!);
    await store.updateMetadata('h1', { metadata: { phase: 'implementing', stoppedBy: null } as any });
    await store.updateMetadata('h1', { metadata: { stoppedBy: { by: 'human' } } as any });
    expect(await rawMetadata('h1')).toMatchObject({
      phase: 'implementing', harness: STACK, stoppedBy: { by: 'harness', reason: 'because' },
    });
  });
});
