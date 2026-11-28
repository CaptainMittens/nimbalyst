// @vitest-environment node

/**
 * Voice mode refuses a session that has a harness. The real `voice-mode:test-connection`
 * handler runs; only the session store read and the microphone check are doubles.
 * The microphone check throws a marker, so a case that passes the harness check ends there.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { handlers, getSessionHarness } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<any>>(),
  getSessionHarness: vi.fn(),
}));

vi.mock('electron', async () => ({
  app: (await import('../../../../../test-stubs/privateUserData')).testApp,
  BrowserWindow: { fromWebContents: vi.fn(() => null), getAllWindows: vi.fn(() => []) },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  systemPreferences: {},
}));
vi.mock('../../../utils/ipcRegistry', () => ({
  safeHandle: (channel: string, handler: (...args: any[]) => Promise<any>) => { handlers.set(channel, handler); },
  safeOn: () => {}, safeOnce: () => {}, removeHandler: () => {}, removeAllListeners: () => {}, isHandlerRegistered: () => false,
}));
vi.mock('../../../utils/privateSettingsStore', () => ({ default: class {
  get(_key: string, fallback?: unknown) { return fallback; }
  set() {}
  onDidChange() { return () => {}; }
  onDidAnyChange() { return () => {}; }
} }));
vi.mock('@nimbalyst/runtime/ai/server/harness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nimbalyst/runtime/ai/server/harness')>()),
  getSessionHarness,
}));
vi.mock('../microphoneAccess', () => ({
  ensureVoiceMicrophoneAccess: vi.fn(async () => { throw new Error('microphone check reached'); }),
}));

import { initVoiceModeService } from '../VoiceModeService';

const LAYER = { source: 'workspace', path: '/p/a.harness', sha256: 'aa', text: 'one' };

async function testConnection(sessionId: string) {
  return handlers.get('voice-mode:test-connection')!({ sender: {} }, '/p', sessionId);
}

describe('voice mode and the harness', () => {
  beforeEach(() => {
    handlers.clear();
    getSessionHarness.mockReset();
    initVoiceModeService();
  });

  it('refuses a session with one layer', async () => {
    getSessionHarness.mockResolvedValue({ layers: [LAYER] });
    await expect(testConnection('s1')).resolves.toEqual({
      success: false,
      message: 'Connection failed: Voice mode does not support a harness yet',
    });
    expect(getSessionHarness).toHaveBeenCalledWith('s1');
  });

  it('does not fail the harness check on an empty stack', async () => {
    getSessionHarness.mockResolvedValue({ layers: [] });
    await expect(testConnection('s1')).resolves.toEqual({
      success: false,
      message: 'Connection failed: microphone check reached',
    });
  });
});
