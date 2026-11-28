// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionOptions } from '../../ProtocolInterface';
import type { JsonRpcClient } from '../jsonRpcClient';
import { prepareCodexShellTracking, setCodexShellTrackingHost } from '../shellTracking';

/**
 * Tests the hook settings that Codex gets for a harnessed session: the timeout, the
 * matcher, and the harness flag that goes to the host app.
 */

const COMMAND = 'owned-hook';
const hostSpy = vi.fn();

/** Builds session options with the given `raw` fields and a session id and workspace. */
function optionsWith(raw: Record<string, unknown>): SessionOptions {
  return { workspacePath: '/w', raw: { nimbalystSessionId: 's1', ...raw } } as SessionOptions;
}

/** The text of the `-c hooks.PreToolUse=...` argument. */
function hooksArg(args: string[]): string {
  const value = args.find((a) => a.startsWith('hooks.PreToolUse='));
  if (!value) throw new Error('no hooks.PreToolUse argument');
  return value;
}

/** Reads the matcher text out of the `-c` argument. */
function matcherOf(arg: string): string {
  const found = /matcher = ("(?:[^"\\]|\\.)*")/.exec(arg);
  if (!found) throw new Error('no matcher in the argument');
  return JSON.parse(found[1]) as string;
}

/** Runs the trust step against a fake Codex that lists two hooks, and returns the PreToolUse definition. */
async function trustDefinitionOf(prepared: NonNullable<Awaited<ReturnType<typeof prepareCodexShellTracking>>>) {
  const own = (eventName: string) => ({
    source: 'sessionFlags', handlerType: 'command', command: COMMAND,
    matcher: '^(Bash|apply_patch|mcp__.*|Agent)$', eventName, key: eventName, currentHash: `hash-${eventName}`, enabled: true,
  });
  const client = { request: vi.fn(async () => ({ data: [{ hooks: [own('preToolUse'), own('postToolUse')] }] })) };
  const trust = (await prepared.trust(client as unknown as JsonRpcClient)) as {
    hooks: { PreToolUse: Array<{ hooks: Array<{ timeout: number }> }> };
  };
  return trust.hooks.PreToolUse[0].hooks[0];
}

beforeEach(() => {
  hostSpy.mockReset();
  hostSpy.mockResolvedValue({ command: COMMAND, env: {}, toolCompleted: vi.fn(), endTurn: vi.fn(), dispose: vi.fn() });
  setCodexShellTrackingHost(hostSpy);
});
afterEach(() => setCodexShellTrackingHost(undefined));

it('the -c hooks.PreToolUse text holds timeout = 10', async () => {
  const prepared = await prepareCodexShellTracking(optionsWith({}));
  expect(hooksArg(prepared!.args)).toContain('timeout = 10');
});

it('the trust definition holds timeout: 10', async () => {
  const prepared = await prepareCodexShellTracking(optionsWith({}));
  expect((await trustDefinitionOf(prepared!)).timeout).toBe(10);
});

it('the matcher holds Agent', async () => {
  const prepared = await prepareCodexShellTracking(optionsWith({}));
  expect(matcherOf(hooksArg(prepared!.args))).toBe('^(Bash|apply_patch|mcp__.*|Agent)$');
});

it('prepareCodexShellTracking passes true to the host when options.raw.nimbalystHarnessed is true, and false when it is false or unset', async () => {
  await prepareCodexShellTracking(optionsWith({ nimbalystHarnessed: true }));
  await prepareCodexShellTracking(optionsWith({ nimbalystHarnessed: false }));
  await prepareCodexShellTracking(optionsWith({}));
  expect(hostSpy.mock.calls.map((c) => c[2])).toEqual([true, false, false]);
});
