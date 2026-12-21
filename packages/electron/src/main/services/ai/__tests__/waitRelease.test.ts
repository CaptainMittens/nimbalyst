// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearLiveInteractivePrompt, noteLiveInteractivePrompt } from '../../../mcp/tools/interactivePromptLiveness';
import {
  clearWaitReleased, configureWaitRelease, endReleasedWait, isWaitReleased, noteReleasedTurnUnwound,
  registerReleasableWait, resetWaitRelease, waitReleaseBlocker, whenWaitReleaseSettles, WAIT_RELEASE_SETTLE_TIMEOUT_MS,
} from '../waitRelease';
import { wireWaitRelease } from '../waitReleaseWiring';

const app = vi.hoisted(() => ({
  minutes: 5 as number,
  getProvider: vi.fn(),
  updateActivity: vi.fn(async () => {}),
  interruptSession: vi.fn(async () => {}),
  info: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('../../SettingsService', () => ({ getSettingsService: () => ({ get: (key: string) => (key === 'ai.waitReleaseMinutes' ? app.minutes : undefined) }) }));
vi.mock('@nimbalyst/runtime/ai/server', () => ({ ProviderFactory: { getProvider: app.getProvider } }));
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({ getSessionStateManager: () => ({ updateActivity: app.updateActivity, interruptSession: app.interruptSession }) }));
vi.mock('../../../utils/logger', () => ({ logger: { main: { info: app.info, warn: app.warn, error: vi.fn() } } }));

const MIN = 60_000;
const QUIET = { toolCallsInFlight: 1, runningTaskToolUseIds: [] as Array<string | undefined>, pendingUserInteraction: false, teammateWork: false };
const base = { minutes: 5, facts: QUIET, waitToolUseIds: ['q1'], livePromptCount: 1, youngestWaitMs: 5 * MIN };

describe('waitReleaseBlocker', () => {
  it('allows a turn that waits on nothing but its questions', () => {
    expect(waitReleaseBlocker(base)).toBeNull();
    // Rule 4: a question call that Claude Code moved to the background is a running task with the id of the question. The provider still counts that call as outstanding, so `toolCallsInFlight` stays 1.
    expect(waitReleaseBlocker({ ...base, facts: { ...QUIET, toolCallsInFlight: 1, runningTaskToolUseIds: ['q1'] } })).toBeNull();
  });

  it.each([
    ['the setting is Never', { minutes: 0 }, false],
    ['no process lives', { facts: null }, false],
    ['no question waits', { waitToolUseIds: [], livePromptCount: 0 }, false],
    ['another prompt is open', { livePromptCount: 2 }, true],
    ['the provider waits on another prompt', { facts: { ...QUIET, pendingUserInteraction: true } }, true],
    ['a teammate lives in the process', { facts: { ...QUIET, teammateWork: true } }, true],
    ['background work lives in the process', { facts: { ...QUIET, runningTaskToolUseIds: ['toolu_bash'] } }, true],
    ['a task with no tool-use id runs', { facts: { ...QUIET, runningTaskToolUseIds: [undefined] } }, true],
    ['another tool call runs', { facts: { ...QUIET, toolCallsInFlight: 2 } }, true],
    ['a tool call runs beside a question that moved to the background', { facts: { ...QUIET, toolCallsInFlight: 2, runningTaskToolUseIds: ['q1'] } }, true],
    ['a newer question has not waited the full time', { youngestWaitMs: 4 * MIN }, true],
  ])('blocks when %s', (_name, change, retry) => {
    expect(waitReleaseBlocker({ ...base, ...change })).toEqual({ reason: expect.any(String), retry });
  });
});

describe('wait release', () => {
  let facts: typeof QUIET | null;
  let minutes: number;
  const settle = vi.fn();
  const deps = {
    minutes: vi.fn(() => minutes), facts: vi.fn(() => facts), closeProcess: vi.fn(),
    setNotStreaming: vi.fn(), setIdle: vi.fn(async () => {}), log: vi.fn(),
  };
  const wait = (sessionId: string, toolUseId = 'q1') => {
    noteLiveInteractivePrompt(sessionId);
    return registerReleasableWait(sessionId, toolUseId, () => { clearLiveInteractivePrompt(sessionId); settle(toolUseId); });
  };
  const release = (sessionId: string) => { wait(sessionId); vi.advanceTimersByTime(5 * MIN); };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    deps.closeProcess.mockImplementation(() => {});
    deps.setNotStreaming.mockImplementation(() => {});
    facts = QUIET;
    minutes = 5;
    configureWaitRelease(deps);
  });
  afterEach(() => { resetWaitRelease(); vi.useRealTimers(); });

  it('releases at the end of the timer and writes one log line', () => { // spec test 1
    wait('s1');
    vi.advanceTimersByTime(5 * MIN - 1);
    expect(deps.closeProcess).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(deps.closeProcess).toHaveBeenCalledWith('s1');
    expect(isWaitReleased('s1')).toBe(true);
    expect(deps.setNotStreaming).toHaveBeenCalledWith('s1');
    expect(deps.setIdle).not.toHaveBeenCalled(); // spec test 10: the idle step sends session:interrupted
    expect(settle).toHaveBeenCalledWith('q1');
    expect(deps.closeProcess.mock.invocationCallOrder[0]).toBeLessThan(settle.mock.invocationCallOrder[0]);
    expect(deps.log.mock.calls).toEqual([['[WaitRelease] Released session s1 after 5 minutes']]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('checks again after a full wait when other work lives in the process', () => { // spec test 2
    facts = { ...QUIET, runningTaskToolUseIds: ['toolu_bash'] };
    wait('s2');
    vi.advanceTimersByTime(5 * MIN);
    expect(deps.closeProcess).not.toHaveBeenCalled();
    expect(isWaitReleased('s2')).toBe(false);
    facts = QUIET;
    vi.advanceTimersByTime(5 * MIN);
    expect(deps.closeProcess).toHaveBeenCalledTimes(1);
    expect(deps.log).toHaveBeenCalledWith('[WaitRelease] Released session s2 after 10 minutes');
  });

  it('stops the timer when the question settles first', () => { // spec test 3
    const unregister = wait('s3');
    unregister();
    vi.advanceTimersByTime(60 * MIN);
    expect(deps.closeProcess).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts no timer when the setting is Never', () => { // spec test 4
    minutes = 0;
    wait('s4');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not release when the setting changes to Never during the wait', () => { // Review Focus 4
    wait('s5');
    minutes = 0;
    vi.advanceTimersByTime(60 * MIN);
    expect(deps.closeProcess).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts no timer before the app connects the module', () => {
    configureWaitRelease(null);
    wait('s6');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases two questions of one turn together, after the newer one waited the full time', () => {
    facts = { ...QUIET, toolCallsInFlight: 2 };
    wait('s7', 'q1');
    vi.advanceTimersByTime(1 * MIN);
    wait('s7', 'q2');
    vi.advanceTimersByTime(4 * MIN);
    expect(deps.closeProcess).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1 * MIN);
    expect(deps.closeProcess).toHaveBeenCalledTimes(1);
    expect(settle.mock.calls).toEqual([['q1'], ['q2']]);
    expect(deps.log).toHaveBeenCalledWith('[WaitRelease] Released session s7 after 6 minutes');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases the other question alone after the user answers one of two', () => { // Review Focus 5
    facts = { ...QUIET, toolCallsInFlight: 2 };
    const answerFirst = wait('s8', 'q1');
    wait('s8', 'q2');
    vi.advanceTimersByTime(1 * MIN);
    answerFirst();
    clearLiveInteractivePrompt('s8');
    facts = QUIET;
    vi.advanceTimersByTime(4 * MIN);
    expect(settle.mock.calls).toEqual([['q2']]);
    expect(deps.closeProcess).toHaveBeenCalledTimes(1);
  });

  it('keeps the waiters and sets no mark when the process close throws', () => {
    deps.closeProcess.mockImplementation(() => { throw new Error('close failed'); });
    wait('s9');
    vi.advanceTimersByTime(5 * MIN);
    expect(isWaitReleased('s9')).toBe(false);
    expect(settle).not.toHaveBeenCalled();
    expect(deps.setNotStreaming).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
  });

  it('still settles the waits and writes the release line when setNotStreaming throws', () => {
    deps.setNotStreaming.mockImplementation(() => { throw new Error('flag failed'); });
    wait('s15');
    vi.advanceTimersByTime(5 * MIN);
    expect(isWaitReleased('s15')).toBe(true);
    expect(settle).toHaveBeenCalledWith('q1');
    expect(vi.getTimerCount()).toBe(0);
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('flag failed'));
    expect(deps.log).toHaveBeenCalledWith('[WaitRelease] Released session s15 after 5 minutes');
  });

  it('logs and checks again after a full wait when the facts hook throws', () => {
    deps.facts.mockImplementationOnce(() => { throw new Error('facts failed'); });
    wait('s16');
    vi.advanceTimersByTime(5 * MIN);
    expect(deps.closeProcess).not.toHaveBeenCalled();
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('facts failed'));
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(5 * MIN);
    expect(deps.closeProcess).toHaveBeenCalledTimes(1);
  });

  it('starts no timer and does not throw when the setting hook throws', () => {
    deps.minutes.mockImplementationOnce(() => { throw new Error('setting failed'); });
    expect(() => wait('s18')).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('setting failed'));
  });

  it('settles the other waits when one settle hook throws', () => {
    facts = { ...QUIET, toolCallsInFlight: 2 };
    noteLiveInteractivePrompt('s17');
    registerReleasableWait('s17', 'q1', () => { clearLiveInteractivePrompt('s17'); throw new Error('settle failed'); });
    wait('s17', 'q2');
    vi.advanceTimersByTime(5 * MIN);
    expect(settle.mock.calls).toEqual([['q2']]);
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('Could not settle question q1'));
    expect(deps.log).toHaveBeenCalledWith('[WaitRelease] Released session s17 after 5 minutes');
  });

  it('keeps the mark until a turn start clears it', () => {
    release('s10');
    expect(isWaitReleased('s10')).toBe(true);
    clearWaitReleased('s10');
    expect(isWaitReleased('s10')).toBe(false);
  });

  it('ends a released wait one time: clears the mark and sets the session idle', async () => {
    release('s11');
    expect(await endReleasedWait('s11')).toBe(true);
    expect(isWaitReleased('s11')).toBe(false);
    expect(deps.setIdle).toHaveBeenCalledWith('s11');
    expect(await endReleasedWait('s11')).toBe(false);
    expect(deps.setIdle).toHaveBeenCalledTimes(1);
  });

  it('lets a caller wait until the released turn unwinds', async () => {
    await whenWaitReleaseSettles('never-released');
    release('s12');
    let done = false;
    const pending = whenWaitReleaseSettles('s12').then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(false);
    noteReleasedTurnUnwound('s12');
    await pending;
    expect(done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await whenWaitReleaseSettles('s12');
  });

  it('stops waiting for the unwind after the settle timeout', async () => {
    release('s13');
    let done = false;
    const pending = whenWaitReleaseSettles('s13').then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(WAIT_RELEASE_SETTLE_TIMEOUT_MS);
    await pending;
    expect(done).toBe(true);
  });

  it('ends the wait for the unwind when a turn start clears the mark', async () => {
    release('s14');
    const pending = whenWaitReleaseSettles('s14');
    clearWaitReleased('s14');
    await pending;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('wireWaitRelease', () => {
  const question = (sessionId: string) => {
    noteLiveInteractivePrompt(sessionId);
    registerReleasableWait(sessionId, 'q1', () => clearLiveInteractivePrompt(sessionId));
  };
  beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); });
  afterEach(() => { resetWaitRelease(); vi.useRealTimers(); });

  it('releases through the setting, the Claude Code provider and the session state', async () => {
    const releaseWaitingTurn = vi.fn();
    app.getProvider.mockImplementation((type: string, id: string) => (type === 'claude-code' && id === 'w1' ? { getWaitReleaseFacts: () => QUIET, releaseWaitingTurn } : null));
    app.minutes = 15;
    wireWaitRelease();
    question('w1');
    vi.advanceTimersByTime(15 * MIN - 1);
    expect(releaseWaitingTurn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(releaseWaitingTurn).toHaveBeenCalledTimes(1);
    expect(app.updateActivity).toHaveBeenCalledWith({ sessionId: 'w1', isStreaming: false });
    expect(app.info).toHaveBeenCalledWith('[WaitRelease] Released session w1 after 15 minutes'); // rule 13
    expect(app.interruptSession).not.toHaveBeenCalled(); // spec test 10: no session:interrupted at the release
    expect(await endReleasedWait('w1')).toBe(true);
    expect(app.interruptSession).toHaveBeenCalledWith('w1');
  });

  it('logs a failed write of the streaming flag', async () => {
    app.getProvider.mockReturnValue({ getWaitReleaseFacts: () => QUIET, releaseWaitingTurn: vi.fn() });
    app.updateActivity.mockRejectedValueOnce(new Error('db closed'));
    app.minutes = 5;
    wireWaitRelease();
    question('w3');
    vi.advanceTimersByTime(5 * MIN);
    await vi.waitFor(() => expect(app.warn).toHaveBeenCalledWith('[WaitRelease] Could not clear the streaming flag of w3: Error: db closed'));
    expect(isWaitReleased('w3')).toBe(true);
  });

  it('leaves a session of another provider alone', () => { // rule 1
    app.getProvider.mockReturnValue(null);
    app.minutes = 5;
    wireWaitRelease();
    question('w2');
    vi.advanceTimersByTime(60 * MIN);
    expect(isWaitReleased('w2')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
