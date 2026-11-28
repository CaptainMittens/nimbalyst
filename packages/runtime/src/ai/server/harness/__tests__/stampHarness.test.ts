// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateSessionPayload } from '../../../adapters/sessionStore';
import type { SessionData } from '../../types';

// Only the one lookup the stamp uses is faked. The runtime barrel is never imported.
const getSession = vi.fn<(id: string) => Promise<SessionData | null>>();
vi.mock('../../../../storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: (id: string) => getSession(id) },
}));

import { resumeHarnessMetadata, stampHarnessMetadata } from '../stampHarness';
import type { StampContext } from '../stampHarness';
import { snapshotLayer, stackHash } from '../harnessStack';
import type { HarnessStack } from '../harnessStack';

/** A temp folder for the harness files these tests write. Removed after the run. */
const dir = mkdtempSync(join(tmpdir(), 'harness-stamp-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/**
 * Writes a file into the temp folder.
 *
 * Args:
 *     name::string
 *         The file name.
 *     text::string
 *         The text to write.
 *
 * Returns:
 *     string
 *         The full path of the new file.
 */
function file(name: string, text: string): string {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

const OK = file('ok.harness', 'harness: demo\nversion: 1\n');
const OK2 = file('ok2.harness', 'harness: second\nversion: 1\n');
const EXT_FILE = file('ext.harness', 'harness: demo\nversion: 1\nextends: other.harness\n');

/** A create payload on the supported provider. */
const P: CreateSessionPayload = { id: 's1', provider: 'claude-code', workspaceId: '/w' };

/** A stored session with no stack. */
const SESSION_NO_STACK: SessionData = { id: 's2', provider: 'claude-code', messages: [], createdAt: 0, updatedAt: 0 };

let PARENT_STACK: HarnessStack;

/**
 * Builds a stored session that holds a stack.
 *
 * Args:
 *     id::string
 *         The session id.
 *     stack::HarnessStack
 *         The stack kept in `metadata.harness`.
 *
 * Returns:
 *     SessionData
 *         The session.
 */
function sessionWith(id: string, stack: HarnessStack): SessionData {
  return { id, provider: 'claude-code', messages: [], createdAt: 0, updatedAt: 0, metadata: { harness: stack } };
}

beforeEach(async () => {
  getSession.mockReset();
  getSession.mockResolvedValue(null);
  PARENT_STACK = {
    layers: [await snapshotLayer('workspace', OK), await snapshotLayer('session', OK2)],
  };
});

/**
 * Runs the stamp with a context that always has a workspace path.
 *
 * Args:
 *     payload::CreateSessionPayload
 *         The create payload.
 *     ctx::Partial<StampContext>
 *         The context fields for this case.
 *
 * Returns:
 *     Promise<{ metadata: { harness: HarnessStack } & Record<string, unknown> }>
 *         The stamped payload, with the harness typed for the assertions.
 */
async function stamp(payload: CreateSessionPayload, ctx: Partial<StampContext>) {
  const out = await stampHarnessMetadata(payload, { workspacePath: '/w', ...ctx });
  return out as CreateSessionPayload & { metadata: { harness: HarnessStack } & Record<string, unknown> };
}

describe('stampHarnessMetadata and resumeHarnessMetadata', () => {
  it('a workspace default gives one workspace layer', async () =>
    expect((await stamp(P, { workspaceDefaultPath: OK })).metadata.harness.layers.map((l) => l.source)).toEqual(['workspace']));

  it('sessionLayerPath adds a final session layer', async () =>
    expect((await stamp(P, { workspaceDefaultPath: OK, sessionLayerPath: OK2 })).metadata.harness.layers.at(-1)?.source).toBe('session'));

  it('a file with extends is refused', () =>
    expect(stamp(P, { workspaceDefaultPath: EXT_FILE })).rejects.toThrow('extends is not supported yet'));

  it('a copilot-cli create with one layer throws', () =>
    expect(stamp({ ...P, provider: 'copilot-cli' }, { workspaceDefaultPath: OK })).rejects.toThrow());

  it('the same stack with isImport stamps and does not throw', async () =>
    expect((await stamp({ ...P, provider: 'copilot-cli' }, { workspaceDefaultPath: OK, isImport: true })).metadata.harness.layers).toHaveLength(1));

  it('resumeHarnessMetadata on a session with no stack returns the current workspace default', async () =>
    expect((await resumeHarnessMetadata(SESSION_NO_STACK, { workspacePath: '/w', workspaceDefaultPath: OK })).layers).toHaveLength(1));

  it('forkOf copies the parent layers; stackHash equals the parent', async () => {
    getSession.mockResolvedValue(sessionWith('parent1', PARENT_STACK));
    const out = await stamp(P, { forkOf: 'parent1' });
    expect(stackHash(out.metadata.harness)).toBe(stackHash(PARENT_STACK));
  });

  it('Review Focus 1: resume with a deleted default file rejects and names the file', () =>
    expect(
      resumeHarnessMetadata(SESSION_NO_STACK, { workspacePath: '/w', workspaceDefaultPath: '/gone/x.harness' }),
    ).rejects.toThrow('/gone/x.harness'));

  // Extra cases for the lead's rulings (not in the brief's 8).
  it('a creator stack comes first as parent layers, then the own layer; other metadata is kept and the input is not changed', async () => {
    getSession.mockResolvedValue(sessionWith('creator', PARENT_STACK));
    const input: CreateSessionPayload = { ...P, metadata: { keep: 1 } };
    const out = await stamp(input, { creatorSessionId: 'creator', sessionLayerPath: OK2 });
    expect(out.metadata.harness.layers.map((l) => l.source)).toEqual(['parent', 'parent', 'session']);
    expect(out.metadata.keep).toBe(1);
    expect(input.metadata).toEqual({ keep: 1 });
  });

  it('an empty-string workspaceDefaultPath counts as no default', async () =>
    expect((await stamp(P, { workspaceDefaultPath: '' })).metadata.harness).toEqual({ layers: [] }));

  it('resume on a session that already has a stack returns it unchanged without reading the default', async () => {
    const session = sessionWith('s3', PARENT_STACK);
    expect(await resumeHarnessMetadata(session, { workspacePath: '/w', workspaceDefaultPath: '/gone/x.harness' })).toBe(PARENT_STACK);
  });
});
