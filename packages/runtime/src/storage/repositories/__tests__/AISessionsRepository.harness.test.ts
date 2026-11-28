// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getWorkspaceDefaultPath,
  setSessionStore,
  setWorkspaceDefaultPathReader,
} from '../../../ai/adapters/sessionStore';
import type { CreateSessionPayload, SessionStore } from '../../../ai/adapters/sessionStore';
import { getSessionHarness } from '../../../ai/server/harness/getSessionHarness';
import type { SessionData } from '../../../ai/server/types';
import type { HarnessStack } from '../../../ai/server/harness/harnessStack';
import { AISessionsRepository } from '../AISessionsRepository';

/** A temp folder for the harness files these tests write. Removed after the run. */
const dir = mkdtempSync(join(tmpdir(), 'harness-session-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const OK = join(dir, 'ok.harness');
writeFileSync(OK, 'harness: demo\nversion: 1\n');

/** A stored stack with two layers. Its text is not read from disk, so `get` must return it unchanged. */
const STACK2: HarnessStack = {
  layers: [
    { source: 'workspace', path: '/w/a.harness', sha256: 'aa', text: 'harness: a\nversion: 1\n' },
    { source: 'session', path: '/w/b.harness', sha256: 'bb', text: 'harness: b\nversion: 1\n' },
  ],
};

/** The narrow store fake: it keeps created payloads and a map of stored sessions. */
const fakeStore = {
  created: [] as CreateSessionPayload[],
  sessions: {} as Record<string, Partial<SessionData>>,
  async create(payload: CreateSessionPayload): Promise<void> {
    fakeStore.created.push(payload);
  },
  async get(id: string): Promise<SessionData | null> {
    return (fakeStore.sessions[id] as SessionData | undefined) ?? null;
  },
};

beforeEach(() => {
  fakeStore.created = [];
  fakeStore.sessions = {};
  setSessionStore(fakeStore as unknown as SessionStore);
  setWorkspaceDefaultPathReader(() => undefined);
});

describe('session harness read', () => {
  it('create with no harness leaves metadata.harness absent', async () => {
    await AISessionsRepository.create({ id: 's1', provider: 'claude-code', workspaceId: '/w' });
    expect(fakeStore.created[0].metadata?.harness).toBeUndefined();
  });

  it('getSessionHarness returns the workspace default stack for a session with none', async () => {
    setWorkspaceDefaultPathReader(() => OK);
    fakeStore.sessions.s2 = { id: 's2', workspacePath: '/w' };
    expect((await getSessionHarness('s2')).layers).toHaveLength(1);
  });

  it('getSessionHarness returns the stored stack unchanged', async () => {
    fakeStore.sessions.s3 = { id: 's3', workspacePath: '/w', metadata: { harness: STACK2 } };
    expect(await getSessionHarness('s3')).toEqual(STACK2);
  });

  it('getSessionHarness gives an empty stack with no reader result, and throws for a missing session', async () => {
    fakeStore.sessions.s4 = { id: 's4', workspacePath: '/w' };
    expect(await getSessionHarness('s4')).toEqual({ layers: [] });
    await expect(getSessionHarness('nope')).rejects.toThrow('nope');
  });

  it('getWorkspaceDefaultPath reads the registered function', () => {
    setWorkspaceDefaultPathReader((workspacePath) => (workspacePath === '/w' ? OK : undefined));
    expect(getWorkspaceDefaultPath('/w')).toBe(OK);
    expect(getWorkspaceDefaultPath('/other')).toBeUndefined();
  });

  it('works when sessionStore is the first module loaded in a fresh module graph, with no reader set at first', async () => {
    vi.resetModules();
    const fresh = await import('../../../ai/adapters/sessionStore');
    const freshHarness = await import('../../../ai/server/harness/getSessionHarness');
    expect(fresh.getWorkspaceDefaultPath('/w')).toBeUndefined();
    fresh.setSessionStore({
      get: async (id: string) => ({ id, workspacePath: '/w' }) as SessionData,
    } as unknown as SessionStore);
    fresh.setWorkspaceDefaultPathReader(() => OK);
    expect((await freshHarness.getSessionHarness('s5')).layers).toHaveLength(1);
  });
});
