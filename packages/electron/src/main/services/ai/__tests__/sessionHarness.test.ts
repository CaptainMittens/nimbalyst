// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { mkdtemp, realpath, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { sessionHarnessRequest } from '../sessionHarness';
import { HarnessGate, type HarnessStack } from '@nimbalyst/runtime/ai/server/harness';

it('binds an idle session, snapshots saved rules, detects stale edits and detaches only its own layer', async () => {
  const workspacePath = await realpath(await mkdtemp(join(tmpdir(), 'harness-picker-')));
  const text = JSON.stringify({
    harness: 'demo',
    version: 1,
    rules: [
      {
        id: 'stop',
        when: 'before-tool',
        if: { tool: 'Write' },
        then: 'deny',
        strength: 'wall',
        reason: 'stop',
        locked: true,
      },
      { id: 'other', when: 'before-tool', if: { tool: 'Edit' }, then: 'ask', strength: 'wall', reason: 'ask' },
    ],
  });
  const path = join(workspacePath, 'one.harness');
  await writeFile(path, text);
  const base = { source: 'workspace' as const, path, sha256: 'prev', text: 'harness: baseline\nversion: 1\n' };
  let stack: HarnessStack = { layers: [base] };
  const deps = {
    load: async () => ({ workspacePath, provider: 'claude-code', stack }),
    busy: vi.fn(() => false),
    confirm: vi.fn(async () => true),
    write: vi.fn(async (_id: string, next: HarnessStack) => {
      stack = next;
    }),
  };
  const target = { workspacePath, sessionId: 's' };
  const next = {
    mode: 'enforce',
    fileRef: { folder: 'workspace', name: 'one.harness' },
    ruleIds: ['stop'],
    sourceDigest: createHash('sha256').update(text).digest('hex'),
    version: 1,
    revision: randomUUID(),
  };
  const input = { ...target, expected: null, next };
  const run = (data: unknown) => sessionHarnessRequest(data, deps);
  await expect(run({ ...input, workspacePath: '/wrong' })).rejects.toThrow(/workspace/);
  await expect(run({ ...input, next: { ...next, ruleIds: ['other'] } })).rejects.toThrow(/locked/i);
  await expect(run({ ...input, next: { ...next, sourceDigest: '0'.repeat(64) } })).rejects.toThrow(/changed/);
  await symlink(path, join(workspacePath, 'alias.harness'));
  await expect(
    run({ ...input, next: { ...next, fileRef: { folder: 'workspace', name: 'alias.harness' } } }),
  ).rejects.toThrow();
  deps.busy.mockReturnValueOnce(true);
  await expect(run(input)).rejects.toThrow(/turn/);
  deps.confirm.mockResolvedValueOnce(false);
  await expect(run(input)).rejects.toThrow(/cancel/i);
  deps.confirm.mockImplementationOnce(async () => {
    await writeFile(path, text + ' ');
    return true;
  });
  await expect(run(input)).rejects.toThrow(/changed/);
  await writeFile(path, text);
  expect(deps.write).not.toHaveBeenCalled();
  const result = await run(input);
  expect(result.assignment).toMatchObject({ ruleIds: ['stop'], mode: 'enforce' });
  expect(stack.layers).toHaveLength(2);
  const gate = new HarnessGate({
    getStack: async () => stack,
    isStopped: () => false,
    onStackBroken: vi.fn(),
    getFixedProtectedPaths: () => [],
    getWorkspaceDefaultHarnessPath: async () => null,
    writeRow: async () => {},
  });
  // Use the persisted snapshot after the file changes. An unselected Edit rule
  // must not generate an approval. The source is no longer needed at dispatch.
  const call = {
    sessionId: 's',
    provider: 'claude-code' as const,
    toolName: 'Edit',
    toolInput: { file_path: join(workspacePath, 'a.txt') },
    cwd: workspacePath,
  };
  const onlySelection = stack.layers[1];
  expect(onlySelection.selection?.ruleIds).toEqual(['stop']);
  await expect(run(input)).rejects.toThrow(/changed/);
  await writeFile(path, 'invalid');
  expect((await gate.decide(call)).kind).toBe('no-decision');
  expect(await gate.decide({ ...call, toolName: 'Write' })).toMatchObject({ kind: 'deny', ruleId: 'stop' });
  expect((await run(target)).assignment).toEqual(result.assignment);
  await run({ ...target, expected: result.assignment!.revision, next: null });
  expect(stack.layers).toEqual([base]);
  expect((await gate.decide({ ...call, toolName: 'Write' })).kind).toBe('no-decision');
  const review = await run({ ...input, next: { ...next, mode: 'review' } });
  expect(review.assignment?.mode).toBe('review');
  expect(stack.layers).toEqual([base]);
});
