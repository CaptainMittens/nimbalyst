// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ handlers: new Map<string, Function>(), create: vi.fn(), get: vi.fn(), updateMetadata: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', on: vi.fn(), getName: () => 'x', getVersion: () => '1' }, ipcMain: { handle: vi.fn(), on: vi.fn() }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../utils/ipcRegistry', () => ({ safeHandle: (k: string, f: Function) => h.handlers.set(k, f), safeOn: vi.fn(), removeHandler: vi.fn() }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({ AISessionsRepository: { create: h.create, get: h.get, updateMetadata: h.updateMetadata } }));

// SessionHandlers pulls in most of main; import and register once for the file.
beforeAll(async () => {
  const { registerSessionHandlers } = await import('../SessionHandlers');
  await registerSessionHandlers();
}, 60_000);

/** A temp folder for the one harness file this test writes. */
const dir = mkdtempSync(join(tmpdir(), 'harness-layer-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('a payload with harnessLayerPath ends the stamped stack with a session layer', async () => {
  const layerPath = join(dir, 'mine.harness');
  writeFileSync(layerPath, 'harness: mine\nversion: 1\n');
  await h.handlers.get('sessions:create')!({}, {
    session: { id: 's1', provider: 'claude-code' },
    workspaceId: '/p',
    harnessLayerPath: layerPath,
  });
  const created = h.create.mock.calls[0][0];
  expect(created.metadata.harness.layers.at(-1).source).toBe('session');
});
