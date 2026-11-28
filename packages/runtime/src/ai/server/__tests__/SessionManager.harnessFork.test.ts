// @vitest-environment node
import { expect, it, vi } from 'vitest';
import type { SessionData } from '../types';
import type { HarnessLayer } from '../harness/harnessStack';

// Only the three repository calls the fork path uses are faked. The runtime barrel is never imported.
const repo = vi.hoisted(() => ({ create: vi.fn(), get: vi.fn(), getBranches: vi.fn() }));
vi.mock('../../../storage/repositories/AISessionsRepository', () => ({ AISessionsRepository: repo }));

import { SessionManager } from '../SessionManager';

/** Two layers as an earlier stamp stored them on the parent session. */
const PARENT_2_LAYERS: HarnessLayer[] = [
  { source: 'workspace', path: '/w/a.harness', sha256: 'aa', text: 'harness: a\nversion: 1\n' },
  { source: 'session', path: '/w/b.harness', sha256: 'bb', text: 'harness: b\nversion: 1\n' },
];

it('branchSession passes forkOf and the create payload carries the same 2 layers', async () => {
  const parent: SessionData = {
    id: 'parent',
    provider: 'claude-code',
    messages: [],
    createdAt: 0,
    updatedAt: 0,
    workspacePath: '/w',
    title: 'Parent',
    metadata: { harness: { layers: PARENT_2_LAYERS } },
  };
  repo.get.mockResolvedValue(parent);
  repo.getBranches.mockResolvedValue([]);
  const manager = new SessionManager();
  vi.spyOn(manager, 'loadSession').mockResolvedValue(parent);

  await manager.branchSession('parent', 1, '/w');

  const created = repo.create.mock.calls[0][0];
  expect(created.branchedFromSessionId).toBe('parent');
  expect(created.metadata.harness.layers).toEqual(PARENT_2_LAYERS);
});
