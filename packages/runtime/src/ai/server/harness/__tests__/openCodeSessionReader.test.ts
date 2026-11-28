// @vitest-environment node
/**
 * `readOpenCodeSession` asks the OpenCode server for one session and hands back its id and
 * parent id. A fake client stands in for the SDK, so no server runs.
 */
import { describe, expect, it, vi } from 'vitest';
import { readOpenCodeSession } from '../openCodeSessionReader';

describe('readOpenCodeSession', () => {
  it('readOpenCodeSession calls client.session.get with the id and returns id and parentID', async () => {
    const get = vi.fn(async () => ({ data: { id: 'ses_1', parentID: 'ses_0', title: 'ignored' } }));
    const createClient = vi.fn(() => ({ session: { get } }));

    expect(await readOpenCodeSession('ses_1', { createClient })).toEqual({ id: 'ses_1', parentID: 'ses_0' });
    expect(get).toHaveBeenCalledWith({ path: { id: 'ses_1' } });
  });
});
