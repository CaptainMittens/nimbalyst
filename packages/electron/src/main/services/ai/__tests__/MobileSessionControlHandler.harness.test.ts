// @vitest-environment node
/**
 * The mobile answer to a tool permission prompt. A harness "ask" is human-only,
 * so a person's "always" must reach the provider, the stored record and the
 * waiting channel as "once". A normal prompt is not touched.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  provider: {
    resolveToolPermission: vi.fn(),
    getPendingPromptReason: vi.fn(),
  },
  deliver: vi.fn(async (_descriptor: any) => true),
}));

vi.mock('electron', () => ({ ipcMain: { listenerCount: () => 0, emit: vi.fn() }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../../utils/logger', () => ({ logger: { ai: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } } }));
vi.mock('../../../tray/TrayManager', () => ({ TrayManager: { getInstance: () => ({ onPromptResolved: vi.fn() }) } }));
vi.mock('../../../window/WindowManager', () => ({ findWindowByWorkspace: vi.fn() }));
vi.mock('../../../mcp/tools/interactiveToolHandlers', () => ({
  getRequestUserInputResponseChannel: vi.fn(),
  getRequestUserInputFallbackResponseChannel: vi.fn(),
  getToolPermissionResponseChannel: (sessionId: string, requestId: string) => `tool-permission-response:${sessionId}:${requestId}`,
}));
vi.mock('../MobilePromptDelivery', () => ({
  deliverMobilePromptResponse: h.deliver,
  resolveSessionProvider: vi.fn(async () => ({ providerType: 'claude-code', provider: h.provider })),
}));
vi.mock('../MobileGitCommitResponse', () => ({ handleGitCommitResponse: vi.fn() }));
vi.mock('../questionTerminalResultLookup', () => ({ isInteractivePromptClosed: vi.fn() }));

import { resolveVoicePromptResponse } from '../MobileSessionControlHandler';

const RID = 'call_perm_harness';
const SESSION = 'session-1';

/** Send a mobile answer and return what the handler handed to the delivery driver. */
async function answer(response: { decision: 'allow' | 'deny'; scope: 'once' | 'session' | 'always' | 'always-all' }) {
  resolveVoicePromptResponse(SESSION, { promptType: 'tool_permission', promptId: RID, response });
  await vi.waitFor(() => expect(h.deliver).toHaveBeenCalledTimes(1));
  return h.deliver.mock.calls[0][0];
}

const pendingReason = (reason: 'harness-ask' | undefined) => h.provider.getPendingPromptReason.mockReturnValue(reason);

beforeEach(() => {
  vi.clearAllMocks();
});

describe('mobile tool_permission answer', () => {
  it('a harness-ask answered always resolves as once; the record has scope once and respondedBy mobile', async () => {
    pendingReason('harness-ask');
    const descriptor = await answer({ decision: 'allow', scope: 'always' });

    expect(h.provider.getPendingPromptReason).toHaveBeenCalledWith(RID);
    expect(descriptor.dbRecord).toMatchObject({ type: 'permission_response', scope: 'once', respondedBy: 'mobile' });
    expect(descriptor.ipcPayload).toMatchObject({ decision: 'allow', scope: 'once' });
    expect(descriptor.deliverToProvider(h.provider)).toBe(true);
    expect(h.provider.resolveToolPermission).toHaveBeenCalledWith(
      RID, expect.objectContaining({ scope: 'once' }), SESSION, 'mobile',
    );
  });

  it('a normal prompt keeps always', async () => {
    pendingReason(undefined);
    const descriptor = await answer({ decision: 'allow', scope: 'always' });

    expect(descriptor.dbRecord).toMatchObject({ scope: 'always' });
    expect(descriptor.deliverToProvider(h.provider)).toBe(true);
    expect(h.provider.resolveToolPermission).toHaveBeenCalledWith(
      RID, expect.objectContaining({ scope: 'always' }), SESSION, 'mobile',
    );
  });
});
