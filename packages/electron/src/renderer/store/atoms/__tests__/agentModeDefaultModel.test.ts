// @vitest-environment node
/**
 * The default model for new sessions, and what "no default" does. Remove on a
 * model that its tool no longer offers clears the stored default when that model
 * is the default: main drops the setting and the app acts as if the user never
 * picked one. An empty value from main never becomes the model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';
import {
  agentModeSettingsAtom,
  clearDefaultAgentModelAtom,
  initAgentModeSettings,
  setAgentModeSettingsAtom,
} from '../appSettings';

const SET_DEFAULT_MODEL = 'settings:set-default-ai-model';
const invoke = vi.fn();

/** What main answers for the stored default model. Every other read comes back empty. */
function mainStoresDefault(model: string | undefined) {
  invoke.mockImplementation(async (channel: string) => (channel === 'settings:get-default-ai-model' ? model : undefined));
}

/** The models the renderer sent to main as the default, in order. */
const writtenDefaults = () =>
  invoke.mock.calls.filter(([channel]) => channel === SET_DEFAULT_MODEL).map(([, model]) => model);

/** A store as the app has it after startup: the default model came from main. */
async function startedWithDefault(model: string) {
  mainStoresDefault(model);
  const store = createStore();
  store.set(agentModeSettingsAtom, await initAgentModeSettings());
  return store;
}

const builtInDefault = () => createStore().get(agentModeSettingsAtom).defaultModel;

describe('default agent model', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    invoke.mockReset();
    (globalThis as { window?: unknown }).window = { electronAPI: { invoke } };
  });

  afterEach(async () => {
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
    delete (globalThis as { window?: unknown }).window;
  });

  it('Remove on the dead default row sends an empty default and leaves defaultModelStored false', async () => {
    const store = await startedWithDefault('claude-code:opus-5');

    store.set(clearDefaultAgentModelAtom, 'claude-code:opus-5');
    await vi.advanceTimersByTimeAsync(1000);

    expect(writtenDefaults()).toEqual(['']);
    expect(store.get(agentModeSettingsAtom)).toMatchObject({
      defaultModel: builtInDefault(),
      defaultModelStored: false,
    });
  });

  it('Remove on a row that is not the default leaves the default alone', async () => {
    const store = await startedWithDefault('claude-code:opus-5');

    store.set(clearDefaultAgentModelAtom, 'claude-code:sonnet-4');
    await vi.advanceTimersByTimeAsync(1000);

    expect(writtenDefaults()).toEqual([]);
    expect(store.get(agentModeSettingsAtom)).toMatchObject({
      defaultModel: 'claude-code:opus-5',
      defaultModelStored: true,
    });
  });

  it('a default write that was already waiting does not bring the removed model back', async () => {
    const store = await startedWithDefault('claude-code:opus-5');
    store.set(setAgentModeSettingsAtom, { defaultModel: 'claude-code:opus-5' });

    store.set(clearDefaultAgentModelAtom, 'claude-code:opus-5');
    await vi.advanceTimersByTimeAsync(1000);

    expect(writtenDefaults()).toEqual(['']);
  });

  it('an empty stored default reads as the built-in default', async () => {
    mainStoresDefault('');

    expect(await initAgentModeSettings()).toMatchObject({
      defaultModel: builtInDefault(),
      defaultModelStored: false,
    });
  });
});
