// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../../../database/PGLiteDatabaseWorker', () => ({ database: { query } }));

import { hasPersistedPlanAnswer } from '../questionTerminalResultLookup';

describe('hasPersistedPlanAnswer', () => {
  const row = (fields: object) => ({ content: JSON.stringify({ type: 'exit_plan_mode_response', requestId: 'plan_1', ...fields }) });

  it('counts an answer from a person, and not a plan that a stopped agent left behind', async () => {
    query.mockResolvedValueOnce({ rows: [row({ approved: false, cancelled: true, respondedBy: 'system' })] });
    await expect(hasPersistedPlanAnswer('s1', 'plan_1')).resolves.toBe(false);

    query.mockResolvedValueOnce({ rows: [row({ approved: false, cancelled: true }), row({ approved: true })] });
    await expect(hasPersistedPlanAnswer('s1', 'plan_1')).resolves.toBe(true);
  });

  it('ignores a row that LIKE matched for another plan', async () => {
    query.mockResolvedValueOnce({ rows: [row({ requestId: 'planX1', approved: true }), { content: 'not json' }] });
    await expect(hasPersistedPlanAnswer('s1', 'plan_1')).resolves.toBe(false);
  });
});
