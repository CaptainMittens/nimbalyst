// @vitest-environment node
/**
 * The Codex provider checks a harnessed session: the permission key, the MCP elicitation answer,
 * the `web_search` switch, the refusal on the old SDK transport, the two public prompt methods,
 * and the `nimbalystHarnessed` flag that the Codex hook (Task 30) reads.
 *
 * The provider is built with fakes, as `OpenAICodexProvider.test.ts` does: a fake protocol, a
 * fake permission service, a fake harness gate, and a fake `getSessionHarness`.
 */
import { createHash } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../harness/getSessionHarness', () => ({ getSessionHarness: vi.fn() }));

import { OpenAICodexProvider } from '../OpenAICodexProvider';
import { configureMcpServers } from '../../services/mcpServerConfig';
import { setSessionStore, type SessionStore } from '../../../adapters/sessionStore';
import { getSessionHarness } from '../../harness/getSessionHarness';
import { setHarnessGate, type HarnessGate, type HarnessInput } from '../../harness/HarnessGate';
import { HarnessUnsupportedError } from '../../harness/harnessProviderSupport';
import type { HarnessStack } from '../../harness/harnessStack';
import type { CodexTransport } from '../OpenAICodexProvider';

const SESSION = 'session-harness';
const THREAD = 'thread-harness';
const RID = 'harness-request';

/**
 * Builds a one-layer stack whose text is the given harness. JSON is valid YAML, so the real
 * parser reads it.
 *
 * @param label - Makes the layer text, and so its hash, different from another stack.
 * @param rules - The rules of the harness.
 * @returns A stack with one layer.
 */
function stackOf(label: string, rules: object[] = []): HarnessStack {
  const text = JSON.stringify({ harness: label, version: 1, rules });
  return {
    layers: [{ source: 'session', path: `/proj/${label}.harness`, sha256: createHash('sha256').update(text).digest('hex'), text }],
  };
}

/**
 * Builds a `before-tool` wall rule for one tool name.
 *
 * @param id - The rule id.
 * @param then - `deny` or `ask`.
 * @param tool - The tool name the rule matches.
 * @returns The rule as a plain object.
 */
const toolRule = (id: string, then: 'deny' | 'ask', tool: string) => ({
  id, when: 'before-tool', if: { tool }, then, reason: `why ${id}`, strength: 'wall',
});

const EMPTY: HarnessStack = { layers: [] };
const STACK_A = stackOf('stack-a');
const STACK_B = stackOf('stack-b');
const WEB_DENY = stackOf('web-deny', [toolRule('no-web', 'deny', 'WebSearch')]);
const WEB_ASK = stackOf('web-ask', [toolRule('ask-web', 'ask', 'WebSearch')]);
const NO_WEB = stackOf('no-web-rule', [toolRule('no-rm', 'deny', 'Bash')]);

/**
 * Builds the params of a Codex MCP elicitation for one tool.
 *
 * @param mcpName - The tool as `mcp__<server>__<tool>`.
 * @param threadId - The Codex thread id of the request.
 * @returns The params, in the shape the provider reads.
 */
function ELICIT(mcpName: string, threadId: string = THREAD) {
  const [, server, tool] = mcpName.split('__');
  return { threadId, serverName: server, message: `approve ${tool}?`, _meta: { tool_name: tool, tool_params: {} } };
}

const getHarness = vi.mocked(getSessionHarness);
const gateDecide = vi.fn(async (input: HarnessInput) => {
  if (input.toolName.endsWith('__rm')) return { kind: 'deny' as const, ruleId: 'no-rm', reason: 'no rm' };
  if (input.toolName.endsWith('__ask')) return { kind: 'ask' as const, ruleId: 'ask-it', reason: 'a person must say' };
  return { kind: 'no-decision' as const };
});

let answerPrompt: (decision: 'allow' | 'deny') => void;
const requestToolPermission = vi.fn();
const service = { requestToolPermission, getPendingReason: vi.fn() };
let createSession: ReturnType<typeof vi.fn>;

/**
 * Builds a provider with a fake protocol and the fake service, with one live session whose
 * running turn is set up, so an elicitation finds its session.
 *
 * @param transport - The transport of the provider.
 * @returns The provider. Private members are reached through `any`, as the sibling tests do.
 */
function makeProvider(transport: CodexTransport = 'app-server'): any {
  createSession = vi.fn();
  const protocol = {
    platform: 'test',
    createSession,
    resumeSession: vi.fn(),
    forkSession: vi.fn(),
    sendMessage: vi.fn(),
    abortSession: vi.fn(),
    cleanupSession: vi.fn(),
  } as any;
  const provider: any = new OpenAICodexProvider({}, { transport, protocol, permissionService: service as any });
  provider.liveProtocolSessions.set(SESSION, { id: THREAD, platform: 'test', raw: {} });
  provider.codexApprovalTurns.set(SESSION, {
    workspacePath: process.cwd(), permissionsPath: process.cwd(), signal: new AbortController().signal, agentVerified: false,
  });
  return provider;
}

/** Waits for the prompt to open, then lets a person answer it. */
async function humanAnswers(decision: 'allow' | 'deny') {
  await vi.waitFor(() => expect(requestToolPermission).toHaveBeenCalled());
  answerPrompt(decision);
}

/**
 * Runs one turn with a protocol that stops at `createSession`, and gives what the protocol got.
 *
 * @param stack - The stack that `getSessionHarness` returns.
 * @returns The options that `createSession` received, and the permission key of the live session.
 */
async function startTurn(stack: HarnessStack) {
  getHarness.mockResolvedValue(stack);
  const provider = makeProvider();
  provider.liveProtocolSessions.clear();
  createSession.mockImplementation(async () => { throw new Error('stop after createSession'); });
  for await (const _chunk of provider.sendMessage('hi', undefined, SESSION, [], process.cwd())) { /* drain */ }
  return { options: createSession.mock.calls[0][0], provider };
}

/**
 * Runs one turn that completes, and gives the permission key the provider stored for the session.
 *
 * @param stack - The stack that `getSessionHarness` returns.
 * @returns The permission key of the live session.
 */
async function keyFor(stack: HarnessStack): Promise<string> {
  getHarness.mockResolvedValue(stack);
  const provider = makeProvider();
  provider.liveProtocolSessions.clear();
  createSession.mockImplementation(async () => ({ id: THREAD, platform: 'test', raw: {} }));
  const protocolSendMessage = (provider.protocol.sendMessage as ReturnType<typeof vi.fn>);
  protocolSendMessage.mockReturnValue({ async *[Symbol.asyncIterator]() { yield { type: 'complete', content: 'ok' }; } });
  for await (const _chunk of provider.sendMessage('hi', undefined, SESSION, [], process.cwd())) { /* drain */ }
  return provider.liveProtocolSessionPermissionKeys.get(SESSION);
}

beforeEach(() => {
  configureMcpServers({ mcpServerPort: null, extensionDevServerPort: null });
  OpenAICodexProvider.setTrustChecker(() => ({ trusted: true, mode: 'allow-all' }));
  OpenAICodexProvider.setPermissionPatternChecker(async () => false);
  OpenAICodexProvider.setPermissionPatternSaver(async () => {});
  OpenAICodexProvider.setSecurityLogger(() => {});
  OpenAICodexProvider.setCodexAuthGate(null);
  // The provider reads a stack only when the host set a session store. getSessionHarness is faked.
  setSessionStore({} as SessionStore);
  gateDecide.mockClear();
  setHarnessGate({ decide: gateDecide } as unknown as HarnessGate);
  getHarness.mockReset();
  getHarness.mockResolvedValue(STACK_A);
  requestToolPermission.mockReset();
  requestToolPermission.mockImplementation(() => new Promise((resolve) => {
    answerPrompt = (decision) => resolve({ decision, scope: 'once' });
  }));
  service.getPendingReason.mockReset();
});

afterEach(() => {
  setHarnessGate(null);
  setSessionStore(null);
  configureMcpServers({ mcpServerPort: null, extensionDevServerPort: null });
});

describe('OpenAICodexProvider harness checks', () => {
  it('the permission key gains |harness:<hash> and changes with the stack', async () => {
    const keyA = await keyFor(STACK_A);
    expect(keyA).toContain('|harness:');
    expect(keyA).not.toBe(await keyFor(STACK_B));
    expect(await keyFor(EMPTY)).not.toContain('|harness:');
  });

  it('an elicitation of a denied MCP tool answers decline', async () => {
    const provider = makeProvider();
    expect(await provider.handleMcpElicitation(ELICIT('mcp__files__rm'))).toEqual({ action: 'decline', content: null, _meta: null });
  });

  it('an ask rule opens a harness-ask prompt; allow answers accept', async () => {
    const provider = makeProvider();
    const answer = provider.handleMcpElicitation(ELICIT('mcp__files__ask'));
    await humanAnswers('allow');
    expect((await answer).action).toBe('accept');
    expect(requestToolPermission).toHaveBeenCalledWith(expect.objectContaining({ requiresUserDecision: 'harness-ask' }));
  });

  it('an ask rule answered deny gives decline', async () => {
    const provider = makeProvider();
    const answer = provider.handleMcpElicitation(ELICIT('mcp__files__ask'));
    await humanAnswers('deny');
    expect((await answer).action).toBe('decline');
  });

  it('an allowed MCP tool answers accept', async () => {
    const provider = makeProvider();
    expect((await provider.handleMcpElicitation(ELICIT('mcp__files__read'))).action).toBe('accept');
  });

  it('a WebSearch deny rule sets web_search to disabled', () => {
    expect(makeProvider().harnessConfigOverrides(WEB_DENY)).toEqual({ web_search: 'disabled' });
  });

  it('a WebSearch ask rule sets web_search to disabled', () => {
    expect(makeProvider().harnessConfigOverrides(WEB_ASK)).toEqual({ web_search: 'disabled' });
  });

  it('no WebSearch rule leaves web_search out', () => {
    expect(makeProvider().harnessConfigOverrides(NO_WEB)).not.toHaveProperty('web_search');
    expect(makeProvider().harnessConfigOverrides(EMPTY)).not.toHaveProperty('web_search');
  });

  it('the sdk transport with one layer throws HarnessUnsupportedError', async () => {
    getHarness.mockResolvedValue(STACK_A);
    const provider = makeProvider('sdk');
    await expect(provider.sendMessage('hi', undefined, SESSION, [], process.cwd()).next()).rejects.toThrow(HarnessUnsupportedError);
    expect(createSession).not.toHaveBeenCalled();
  });

  it('getPendingPromptReason gives harness-ask for a pending ask and getToolPermissionService gives the service', () => {
    const provider = makeProvider();
    service.getPendingReason.mockImplementation((id: string) => (id === RID ? 'harness-ask' : undefined));
    expect(provider.getPendingPromptReason(RID)).toBe('harness-ask');
    expect(provider.getPendingPromptReason('other')).toBeUndefined();
    expect(provider.getToolPermissionService()).toBe(service);
  });

  it('no gate set: an elicitation on a non-empty stack answers decline, and on an empty stack accept', async () => {
    const provider = makeProvider();
    setHarnessGate(null);
    getHarness.mockResolvedValue(STACK_A);
    expect((await provider.handleMcpElicitation(ELICIT('mcp__files__read'))).action).toBe('decline');
    getHarness.mockResolvedValue(EMPTY);
    expect((await provider.handleMcpElicitation(ELICIT('mcp__files__read'))).action).toBe('accept');
  });

  it('sendMessage sets options.raw.nimbalystHarnessed to true for a non-empty stack and leaves it unset for an empty stack', async () => {
    expect((await startTurn(STACK_A)).options.raw.nimbalystHarnessed).toBe(true);
    expect((await startTurn(EMPTY)).options.raw.nimbalystHarnessed).toBeUndefined();
  });

  it('sendMessage merges the web_search switch into the config overrides of a harnessed session', async () => {
    expect((await startTurn(WEB_DENY)).options.raw.codexConfigOverrides.web_search).toBe('disabled');
    expect((await startTurn(NO_WEB)).options.raw.codexConfigOverrides).not.toHaveProperty('web_search');
  });

  it('an elicitation whose tool cannot be named declines for a harnessed session and accepts for an empty stack', async () => {
    const provider = makeProvider();
    // A display title is not a tool id, so `tool_title` alone leaves the tool unnamed.
    const unnamed = { threadId: THREAD, serverName: 'files', _meta: { tool_title: 'Remove files' } };
    getHarness.mockResolvedValue(STACK_A);
    expect((await provider.handleMcpElicitation(unnamed)).action).toBe('decline');
    getHarness.mockResolvedValue(EMPTY);
    expect((await provider.handleMcpElicitation(unnamed)).action).toBe('accept');
    expect(gateDecide).not.toHaveBeenCalled();
  });

  it('an elicitation whose thread maps to no live session, but whose context names a harnessed session, runs the gate', async () => {
    const provider = makeProvider();
    const context = { nimbalystSessionId: SESSION, workspacePath: process.cwd() };
    const answer = await provider.handleMcpElicitation(ELICIT('mcp__files__rm', 'unknown-thread'), context);
    expect(answer).toEqual({ action: 'decline', content: null, _meta: null });
    expect(gateDecide).toHaveBeenCalledWith(expect.objectContaining({ sessionId: SESSION, toolName: 'mcp__files__rm' }));
  });

  it('an elicitation of a thread that no live session owns answers accept without the gate', async () => {
    const provider = makeProvider();
    expect((await provider.handleMcpElicitation(ELICIT('mcp__files__rm', 'unknown-thread'))).action).toBe('accept');
    expect(gateDecide).not.toHaveBeenCalled();
  });
});
