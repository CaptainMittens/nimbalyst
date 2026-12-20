// @vitest-environment node
import { createHash } from 'crypto';
import { mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findUnreadableShell, parseHarness } from '@nimbalyst/extension-sdk/harness';
import { initShellParserFromPackages } from '@nimbalyst/extension-sdk/harness/node';
import { GATE_BUDGET_MS, HarnessGate, decideWithGate, getHarnessGate, setHarnessGate } from '../HarnessGate';
import type { HarnessInput } from '../HarnessGate';
import { childStack } from '../harnessStack';
import type { HarnessStack } from '../harnessStack';

// Keep the real parser and shell reader, but wrap them so a test can count calls and make one fail.
vi.mock('@nimbalyst/extension-sdk/harness', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@nimbalyst/extension-sdk/harness')>();
  return {
    ...actual,
    parseHarness: vi.fn(actual.parseHarness),
    findUnreadableShell: vi.fn(actual.findUnreadableShell),
  };
});

/** A throw-away folder that holds no real files; the gate only compares paths. */
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'harness-gate-')));
const STACK_FILE = join(ROOT, 'stack.harness');
const FIXED_PATH = join(ROOT, 'fixed', 'codex-shell-hook.cjs');
const LATE = join(ROOT, 'late.harness');

/** The base Bash call. Each test spreads it and changes the parts it needs. */
const BASH: HarnessInput = {
  sessionId: 's1',
  provider: 'claude-code',
  toolName: 'Bash',
  toolInput: { command: 'ls' },
  cwd: ROOT,
};
const rm: HarnessInput = { ...BASH, toolInput: { command: 'rm -rf build' } };

/**
 * Builds a Write call for one file.
 *
 * Args:
 *     file::string
 *         The path the call writes to.
 *
 * Returns:
 *     HarnessInput
 *         The call.
 */
const WRITE = (file: string): HarnessInput => ({ ...BASH, toolName: 'Write', toolInput: { file_path: file } });

/**
 * Builds one harness layer from harness text. JSON is valid YAML, so the real parser reads it.
 *
 * Args:
 *     body::object | string
 *         The harness as an object (turned into JSON text) or as raw text.
 *
 * Returns:
 *     HarnessStack['layers'][number]
 *         A layer whose path is the stack file.
 */
function layer(body: object | string): HarnessStack['layers'][number] {
  const text = typeof body === 'string' ? body : JSON.stringify({ harness: 'demo', version: 1, ...body });
  return { source: 'session', path: STACK_FILE, sha256: createHash('sha256').update(text).digest('hex'), text };
}

/**
 * Builds a `before-tool` rule that matches `rm` on Bash.
 *
 * Args:
 *     id::string
 *         The rule id.
 *     then::string
 *         The `then` value, such as `deny`.
 *     strength::string
 *         The strength, such as `wall`.
 *     reason::string
 *         The reason text.
 *
 * Returns:
 *     object
 *         The rule as a plain object.
 */
const rmRule = (id: string, then: string, strength = 'wall', reason = `why ${id}`) => ({
  id, when: 'before-tool', if: { tool: 'Bash', command: '^rm\\b' }, then, reason, strength,
});

const EMPTY: HarnessStack = { layers: [] };
const NO_RM: HarnessStack = { layers: [layer({ rules: [rmRule('no-rm', 'deny')] })] };
const ASK_RM: HarnessStack = { layers: [layer({ rules: [rmRule('ask-rm', 'ask')] })] };
const ALLOW_RM: HarnessStack = { layers: [layer({ rules: [rmRule('allow-rm', 'allow')] })] };
const ASK_AND_DENY: HarnessStack = { layers: [ASK_RM.layers[0], NO_RM.layers[0]] };
const BROKEN: HarnessStack = { layers: [layer('rules: nope\n')] };
const PHASES_ONLY: HarnessStack = { layers: [layer({ phases: ['plan', 'build'] })] };

/**
 * Builds a stack with one rule of the given strength.
 *
 * Args:
 *     level::string
 *         `warn` or `log`.
 *     id::string
 *         The rule id.
 *     reason::string
 *         The reason text.
 *
 * Returns:
 *     HarnessStack
 *         A one-layer stack.
 */
const stackWith = (level: string, id: string, reason: string): HarnessStack => ({
  layers: [layer({ rules: [rmRule(id, 'deny', level, reason)] })],
});

/** The fake dependencies of the gate. Rebuilt by every `makeGate` call. */
let deps: ReturnType<typeof makeDeps>;

/**
 * Builds fake dependencies for the gate.
 *
 * Args:
 *     over::object
 *         `stack` is what `getStack` gives, `stopped` is the stop flag, `delayMs` makes `getStack`
 *         take that many milliseconds, and `throws` makes `getStack` fail.
 *
 * Returns:
 *     object
 *         One `vi.fn` per dependency.
 */
function makeDeps(over: { stack?: HarnessStack; stopped?: boolean; delayMs?: number; throws?: boolean }) {
  const stack = over.stack ?? EMPTY;
  return {
    getStack: vi.fn(async (_id: string): Promise<HarnessStack> => {
      if (over.throws) throw new Error('boom');
      if (over.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, over.delayMs));
      return stack;
    }),
    isStopped: vi.fn((_id: string) => over.stopped === true),
    onStackBroken: vi.fn((_id: string, _reason: string) => undefined),
    getFixedProtectedPaths: vi.fn(() => [FIXED_PATH]),
    getWorkspaceDefaultHarnessPath: vi.fn(async (_id: string): Promise<string | null> => null),
    writeRow: vi.fn(async (_id: string, _level: 'warn' | 'log', _text: string) => undefined),
  };
}

/**
 * Builds a gate over fake dependencies.
 *
 * Args:
 *     over::object
 *         The options of `makeDeps`.
 *
 * Returns:
 *     HarnessGate
 *         The gate. The fakes sit in the module variable `deps`.
 */
function makeGate(over: Parameters<typeof makeDeps>[0] = {}): HarnessGate {
  deps = makeDeps(over);
  return new HarnessGate(deps);
}

beforeAll(async () => {
  await initShellParserFromPackages();
});

beforeEach(() => {
  vi.mocked(parseHarness).mockClear();
  vi.mocked(findUnreadableShell).mockClear();
  setHarnessGate(null);
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

describe('HarnessGate', () => {
  it('1 empty stack gives no-decision', async () => expect(await makeGate({ stack: EMPTY }).decide(rm)).toEqual({ kind: 'no-decision' }));
  it('2 a deny rule gives deny with its id', async () => expect(await makeGate({ stack: NO_RM }).decide(rm)).toMatchObject({ kind: 'deny', ruleId: 'no-rm' }));
  it('3 deny beats ask', async () => expect(await makeGate({ stack: ASK_AND_DENY }).decide(rm)).toMatchObject({ kind: 'deny' }));
  it('4 an ask rule gives ask', async () => expect(await makeGate({ stack: ASK_RM }).decide(rm)).toMatchObject({ kind: 'ask', ruleId: 'ask-rm' }));
  it('5 allow is no-decision', async () => expect(await makeGate({ stack: ALLOW_RM }).decide(rm)).toEqual({ kind: 'no-decision' }));
  it('6 a thrown error on a harnessed session gives deny harness:error (SC4)', async () =>
    expect(await makeGate({ stack: NO_RM, throws: true }).decide({ ...rm, harnessed: true })).toMatchObject({ kind: 'deny', ruleId: 'harness:error' }));
  it('7 a check over 10,000 ms on a harnessed session gives deny harness:error (fake timers)', async () => {
    vi.useFakeTimers();
    const p = makeGate({ stack: NO_RM, delayMs: GATE_BUDGET_MS + 5000 }).decide({ ...rm, harnessed: true });
    await vi.advanceTimersByTimeAsync(GATE_BUDGET_MS + 1);
    expect(await p).toMatchObject({ kind: 'deny', ruleId: 'harness:error', reason: expect.stringContaining('The machine may be busy') });
  });
  it('7b a 3,000 ms check on a busy machine still gets the rule answer, not harness:error (fake timers)', async () => {
    vi.useFakeTimers();
    const p = makeGate({ stack: NO_RM, delayMs: 3000 }).decide({ ...rm, harnessed: true });
    await vi.advanceTimersByTimeAsync(3001);
    expect(await p).toMatchObject({ kind: 'deny', ruleId: 'no-rm' });
  });
  it('8 a stack that does not compile calls onStackBroken once and denies harness:error', async () => {
    const g = makeGate({ stack: BROKEN });
    expect(await g.decide(rm)).toMatchObject({ ruleId: 'harness:error' });
    expect(deps.onStackBroken).toHaveBeenCalledTimes(1);
  });
  it('9 a stopped session gives deny harness:stopped (SC18)', async () => expect(await makeGate({ stack: NO_RM, stopped: true }).decide(rm)).toMatchObject({ ruleId: 'harness:stopped' }));
  it('10 an unreadable command gives deny harness:unreadable-command', async () => expect(await makeGate({ stack: NO_RM }).decide({ ...BASH, toolInput: { command: 'echo $(whoami)' } })).toMatchObject({ ruleId: 'harness:unreadable-command' }));
  it('11 a Write to a stack file gives deny harness:protected', async () => expect(await makeGate({ stack: NO_RM }).decide(WRITE(STACK_FILE))).toMatchObject({ ruleId: 'harness:protected' }));
  it('12 a Write to a getFixedProtectedPaths() path gives deny harness:protected', async () => expect(await makeGate({ stack: NO_RM }).decide(WRITE(FIXED_PATH))).toMatchObject({ ruleId: 'harness:protected' }));
  it.each(['renderer_eval', 'extension_test_run'])('13-14 mcp__nimbalyst-extension-dev__%s gives deny harness:protected (SC20)', async (t) =>
    expect(await makeGate({ stack: NO_RM }).decide({ ...BASH, toolName: `mcp__nimbalyst-extension-dev__${t}`, toolInput: {} })).toMatchObject({ ruleId: 'harness:protected' }));
  it('15 the same call with an empty stack gives no-decision', async () =>
    expect(await makeGate({ stack: EMPTY }).decide({ ...BASH, toolName: 'mcp__nimbalyst-extension-dev__renderer_eval', toolInput: {} })).toEqual({ kind: 'no-decision' }));
  it('16 a mocked parser load failure gives deny harness:error for a Bash call', async () => {
    vi.mocked(findUnreadableShell).mockImplementationOnce(() => {
      throw new Error('shell parser not loaded');
    });
    expect(await makeGate({ stack: NO_RM }).decide(rm)).toMatchObject({ ruleId: 'harness:error' });
  });
  it.each(['warn', 'log'])('17-18 a %s rule gives no-decision and one writeRow call', async (level) => {
    expect(await makeGate({ stack: stackWith(level, 'r1', 'why') }).decide(rm)).toEqual({ kind: 'no-decision' });
    expect(deps.writeRow).toHaveBeenCalledTimes(1);
    expect(deps.writeRow).toHaveBeenCalledWith('s1', level, `Harness ${level} r1: why`);
  });
  it('19 a second call with the same stack hash does not compile the stack again', async () => {
    const g = makeGate({ stack: NO_RM });
    await g.decide(rm);
    await g.decide(rm);
    expect(vi.mocked(parseHarness)).toHaveBeenCalledTimes(1);
  });
  it('20 a stopped session with an empty stack gives deny harness:stopped', async () => expect(await makeGate({ stack: EMPTY, stopped: true }).decide(rm)).toMatchObject({ ruleId: 'harness:stopped' }));
  it('21 an mcp__files__write call whose input holds a stack file path gives deny harness:protected', async () =>
    expect(await makeGate({ stack: NO_RM }).decide({ ...BASH, toolName: 'mcp__files__write', toolInput: { path: STACK_FILE } })).toMatchObject({ ruleId: 'harness:protected' }));
  it('22 a Write to the path getWorkspaceDefaultHarnessPath returns later is denied on the next call', async () => {
    const g = makeGate({ stack: NO_RM });
    expect(await g.decide(WRITE(LATE))).toEqual({ kind: 'no-decision' });
    deps.getWorkspaceDefaultHarnessPath.mockResolvedValue(LATE);
    expect(await g.decide(WRITE(LATE))).toMatchObject({ ruleId: 'harness:protected' });
  });
  it('23 on an empty stack an OpenCode execute call gives no-decision', async () =>
    expect(await makeGate({ stack: EMPTY }).decide({ ...BASH, provider: 'opencode', toolName: 'execute', toolInput: { code: '1' } })).toEqual({ kind: 'no-decision' }));
  it('24 on a non-empty stack the same execute call gives deny harness:error', async () =>
    expect(await makeGate({ stack: NO_RM }).decide({ ...BASH, provider: 'opencode', toolName: 'execute', toolInput: { code: '1' } })).toMatchObject({ ruleId: 'harness:error' }));
  it('25 Review Focus 2: a layer with no before-tool rule lets ls run and still denies a Write to a stack file', async () => {
    const g = makeGate({ stack: PHASES_ONLY });
    expect(await g.decide({ ...BASH, toolInput: { command: 'ls' } })).toEqual({ kind: 'no-decision' });
    expect(await g.decide(WRITE(STACK_FILE))).toMatchObject({ ruleId: 'harness:protected' });
  });
  it('26 Review Focus 4: a Bash call with input {} or { command: 42 } gives deny harness:unreadable-command', async () => {
    for (const toolInput of [{}, { command: 42 }]) {
      expect(await makeGate({ stack: NO_RM }).decide({ ...BASH, toolInput })).toMatchObject({ ruleId: 'harness:unreadable-command' });
    }
  });
  it('27 Review Focus 4: toolInput undefined or null on any tool does not throw', async () => {
    for (const toolInput of [undefined, null]) {
      await expect(makeGate({ stack: NO_RM }).decide({ ...BASH, toolName: 'Write', toolInput })).resolves.toHaveProperty('kind');
    }
  });
  it('28 decideWithGate with no gate set and a non-empty stack gives deny harness:error; with a gate set it uses the gate', async () => {
    setHarnessGate(null);
    expect(await decideWithGate(rm, async () => NO_RM)).toMatchObject({ kind: 'deny', ruleId: 'harness:error' });
    const g = makeGate({ stack: NO_RM });
    setHarnessGate(g);
    expect(getHarnessGate()).toBe(g);
    expect(await decideWithGate(rm, async () => EMPTY)).toMatchObject({ kind: 'deny', ruleId: 'no-rm' });
  });
  it('29 decideWithGate with no gate set and an empty stack gives no-decision', async () => {
    setHarnessGate(null);
    expect(await decideWithGate(rm, async () => EMPTY)).toEqual({ kind: 'no-decision' });
  });
  it('30 decideWithGate with no gate set and a getStack that throws gives deny harness:error for a harnessed session', async () => {
    setHarnessGate(null);
    expect(await decideWithGate({ ...rm, harnessed: true }, async () => { throw new Error('x'); })).toMatchObject({ kind: 'deny', ruleId: 'harness:error' });
  });
  it('31 an OpenCode bare MCP name (files_write, no mcp__ prefix) whose input holds a stack file path gives deny harness:protected', async () =>
    expect(await makeGate({ stack: NO_RM }).decide({ ...BASH, provider: 'opencode', toolName: 'files_write', toolInput: { path: STACK_FILE } })).toMatchObject({ ruleId: 'harness:protected' }));
  it('32 SendMessage (an SDK-native tool, not MCP) whose input names a stack file gives no-decision', async () =>
    expect(await makeGate({ stack: NO_RM }).decide({ ...BASH, toolName: 'SendMessage', toolInput: { message: `please read ${STACK_FILE}` } })).toEqual({ kind: 'no-decision' }));
  it('33 Monitor (it runs commands, so it stays on the string scan) whose input names a stack file gives deny harness:protected', async () =>
    expect(await makeGate({ stack: NO_RM }).decide({ ...BASH, toolName: 'Monitor', toolInput: { command: `tail -f ${STACK_FILE}` } })).toMatchObject({ ruleId: 'harness:protected' }));
});

/** A session with no harness must behave as before: the gate has "no decision" (F3). */
describe('HarnessGate for a session with no harness', () => {
  it('34 a stack that cannot be read gives no-decision when the session is not known as harnessed', async () =>
    expect(await makeGate({ stack: NO_RM, throws: true }).decide(rm)).toEqual({ kind: 'no-decision' }));
  it('35 a read that takes over 10,000 ms gives no-decision when the session is not known as harnessed', async () => {
    vi.useFakeTimers();
    const p = makeGate({ stack: NO_RM, delayMs: GATE_BUDGET_MS + 5000 }).decide(rm);
    await vi.advanceTimersByTimeAsync(GATE_BUDGET_MS + 1);
    expect(await p).toEqual({ kind: 'no-decision' });
  });
  it('36 the gate remembers a session it saw with a layer, so a later unreadable stack gives deny', async () => {
    const g = makeGate({ stack: NO_RM });
    expect(await g.decide(rm)).toMatchObject({ kind: 'deny', ruleId: 'no-rm' });
    deps.getStack.mockRejectedValueOnce(new Error('boom'));
    expect(await g.decide(rm)).toMatchObject({ kind: 'deny', ruleId: 'harness:error' });
  });
  it('37 the memory is for that session only', async () => {
    const g = makeGate({ stack: NO_RM });
    await g.decide(rm);
    deps.getStack.mockRejectedValueOnce(new Error('boom'));
    expect(await g.decide({ ...rm, sessionId: 'other' })).toEqual({ kind: 'no-decision' });
  });
  it('38 a harnessed flag with an empty stack gives no-decision', async () =>
    expect(await makeGate({ stack: EMPTY }).decide({ ...rm, harnessed: true })).toEqual({ kind: 'no-decision' }));
  it('39 decideWithGate with no gate set and an unreadable stack gives no-decision when not harnessed', async () => {
    setHarnessGate(null);
    expect(await decideWithGate(rm, async () => { throw new Error('x'); })).toEqual({ kind: 'no-decision' });
  });
});
describe('session toolbar selection', () => {
  it('recompiles a subset of the same snapshot and never weakens a base layer', async () => {
    const current = layer({ rules: [rmRule('block', 'deny'), rmRule('confirm', 'ask')] });
    const stack = { layers: [current] };
    const gate = makeGate({ stack });
    const selection = { mode: 'enforce' as const, ruleIds: ['confirm'], revision: 'a' };
    current.selection = selection;
    expect((await gate.decide(rm)).kind).toBe('ask');
    current.selection = { ...selection, ruleIds: ['block'] };
    expect((await gate.decide(rm)).kind).toBe('deny');
    current.selection = { ...selection, mode: 'monitor' };
    expect((await gate.decide(rm)).kind).toBe('no-decision');
    expect(deps.writeRow).toHaveBeenCalledWith('s1', 'log', expect.stringContaining('confirm'));
    stack.layers.push(NO_RM.layers[0]);
    expect((await gate.decide(rm)).kind).toBe('deny');
  });
  it('uses the selected role without weakening a full workspace default in child sessions', async () => {
    const rule = { ...rmRule('check-role', 'deny'), if: { tool: 'Bash', role: ['writer'] } };
    const base = layer({ roles: { writer: {}, reader: {} }, rules: [rule] });
    const subset = {
      ...base,
      selection: { role: 'reader', mode: 'enforce' as const, revision: 'a', ruleIds: ['check-role'] },
    };
    const gate = makeGate({ stack: { layers: [subset] } });
    expect((await gate.decide(rm)).kind).toBe('no-decision');
    subset.selection.role = 'writer';
    expect((await gate.decide(rm)).kind).toBe('deny');
    expect(childStack({ layers: [subset] }, base, null).layers).toHaveLength(2);
  });
  it('rejects missing rule ids instead of silently allowing the call', async () => {
    const current = { ...NO_RM.layers[0], selection: { mode: 'enforce' as const, ruleIds: ['gone'], revision: 'a' } };
    expect(await makeGate({ stack: { layers: [current] } }).decide(BASH)).toMatchObject({
      kind: 'deny',
      ruleId: 'harness:error',
    });
  });
});
