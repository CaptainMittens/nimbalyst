// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createBackendDatabaseClient } from '../backendDatabaseClient';

describe('backend database client', () => {
  it('rejects without the grant and sends nothing', async () => {
    const call = vi.fn();
    const client = createBackendDatabaseClient(() => {
      throw new Error('Permission not granted: nimbalyst-workspace-history-read');
    }, call);
    await expect(client.query('sessions', { updatedSince: '2026-11-15T00:00:00Z' })).rejects.toThrow(
      'Permission not granted: nimbalyst-workspace-history-read',
    );
    expect(call).not.toHaveBeenCalled();
  });

  it('forwards the name and args with the grant', async () => {
    const call = vi.fn(async () => ({ rows: [], more: false, nextAfterId: null }));
    await expect(
      createBackendDatabaseClient(() => {}, call).query('toolUsage', { day: '2026-11-28' }),
    ).resolves.toEqual({ rows: [], more: false, nextAfterId: null });
    expect(call).toHaveBeenCalledWith('toolUsage', { day: '2026-11-28' });
  });
});
