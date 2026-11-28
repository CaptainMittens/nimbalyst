// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

/**
 * Tests that a Codex session with a harness refuses to start when the hook cannot be
 * installed or trusted. `child_process.spawn` is a fake, so no real Codex runs.
 */

const spawnMock = vi.fn();
vi.mock('node:child_process', () => ({ spawn: (...args: unknown[]) => spawnMock(...args), default: { spawn: (...args: unknown[]) => spawnMock(...args) } }));
vi.mock('../codexAppServer/codexAppServerBinary', () => ({
  resolveCodexBinaryPath: () => '/fake/codex',
  resolveCodexBinaryFromModules: () => '/fake/codex',
  getCodexVendorPathEntries: () => [],
}));

const prepare = vi.hoisted(() => vi.fn());
vi.mock('../codexAppServer/shellTracking', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../codexAppServer/shellTracking')>()),
  prepareCodexShellTracking: prepare,
}));

import { CodexAppServerProtocol } from '../CodexAppServerProtocol';

/** A fake Codex process. It answers the `initialize` request and nothing else. */
class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;
  constructor() {
    super();
    let buffer = '';
    this.stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = JSON.parse(buffer.slice(0, idx)) as { id?: number; method?: string };
        buffer = buffer.slice(idx + 1);
        if (line.method === 'initialize') this.stdout.write(JSON.stringify({ id: line.id, result: {} }) + '\n');
      }
    });
  }
  kill(): boolean {
    this.killed = true;
    this.emit('exit', 0, null);
    return true;
  }
}

const HARNESSED = { workspacePath: '/w', raw: { nimbalystSessionId: 's1', nimbalystHarnessed: true } };
const startHarnessed = () => new CodexAppServerProtocol().createSession(HARNESSED);

let child: FakeChild;
let dispose: ReturnType<typeof vi.fn>;
beforeEach(() => {
  child = new FakeChild();
  spawnMock.mockReset();
  spawnMock.mockReturnValue(child);
  prepare.mockReset();
  dispose = vi.fn();
});
afterEach(() => {
  if (!child.killed) child.kill();
});

it('a harnessed session refuses to start when prepareCodexShellTracking returns undefined', async () => {
  prepare.mockResolvedValue(undefined);
  await expect(startHarnessed()).rejects.toThrow();
  expect(spawnMock).not.toHaveBeenCalled();
});

it('the same when the trust step throws', async () => {
  const trust = vi.fn().mockRejectedValue(new Error('trust failed'));
  prepare.mockResolvedValue({
    registration: { command: 'owned-hook', env: {}, toolCompleted: vi.fn(), endTurn: vi.fn(), dispose },
    args: [],
    trust,
  });
  await expect(startHarnessed()).rejects.toThrow('trust failed');
  expect(trust).toHaveBeenCalledTimes(1);
  expect(dispose).toHaveBeenCalled();
});
