# Wait Release Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the `claude` process of a Claude Code session that waited on a Nimbalyst question for the set time, keep the question card and the "waits" markers, and start a new turn when a late answer arrives.

**Architecture:** One new main-process module, `waitRelease.ts`, holds a timer for each waiting question, a pure check, the release step and a "released" mark. The release uses the provider's Stop teardown without the Stop count, and settles each question waiter with a new reason that sends no tool result and keeps the markers. Guards at the turn end keep a release from acting as a turn end. One shared late-answer step starts the new turn from the desktop card, the phone, voice and a parent session.

**Tech Stack:** TypeScript, Electron main process, `@anthropic-ai/claude-agent-sdk` 0.3.336, `@modelcontextprotocol/sdk` 1.32.2, the Zod settings registry, React with Jotai, vitest 4.1.12 with fake timers.

**Spec:** `docs/superpowers/specs/2026-12-20-session-wait-memory-design.md`. Read the spec before each task. "Rule N" and "spec test N" in this plan are the numbers in the spec.

**Code read at:** `0f58c2312` on 2026-12-20. Line numbers in this plan are from that commit. Find each anchor again with `rg` before an edit.

**Place of this file:** next to its spec. The repository ignores each folder with the name `plans` (`.gitignore:187`), so git does not track a file in `docs/superpowers/plans/`.

## Global Constraints

- Scope: sessions with the `provider` `claude-code`, and the tools Nimbalyst `AskUserQuestion` and Nimbalyst `PromptForUserInput`. No other provider, no `claude-code-cli` session and no other prompt type.
- Setting text: "Free memory while a session waits for your answer". Values: 5 minutes (default), 15 minutes, 60 minutes, Never. Place: Settings, the Agent Features panel, below "Sending while the agent is working".
- A release sends no `session:completed`, no `session:error` and no `session:interrupted` event. A parent session gets no report. No queued message and no wakeup starts.
- A release adds no model step. A released call sends no tool result to Claude Code.
- A released session keeps the status `waiting_for_input`, the saved flag `hasPendingPrompt` and the "waiting for your response" flag of the open windows.
- The late-answer message for a question starts with `[Resuming after answering a question]`.
- The log line is `[WaitRelease] Released session <session id> after <n> minutes`.
- No new dependency. Each task has a Libraries line.
- No new confirmation step, and no restriction that the spec does not name.
- Each behavior change has a test that fails first. A step says so when a test only pins behavior that exists today.
- Run test files with `pnpm exec vitest --run <path>` from the repository root. One step may name 2 or 3 test files in one command. Never run the full suite. Task 10 runs the gate one time.
- Tests live in `__tests__`. A test with no DOM starts with `// @vitest-environment node`. Extend the test file that the task names. Mock the narrowest module. Never mock or import the `@nimbalyst/runtime` barrel.
- Each new or edited function, method, interface, type and constant gets the comment layout in `docs/TSDOC_ARGS_LAYOUT.md`. A test gets the summary line only.
- Code comments and log text name GitHub issues as `#123`. Do not write a tracker key in code or in a commit message.
- No emojis. No hard line wraps in markdown. No whole-file `Write` on a file that exists.
- Git: only the lead (Opus, Fable or Mythos) commits. A Sonnet or Haiku builder stops before each commit step and reports its changed files. Stage by explicit path. Each commit message ends with `Signed-off-by: Joshua Richter <jrichter5781@gmail.com>`. This plan has no push: the fork is public, and a push needs the owner's yes.

## Review Focus

The spec does not name these five cases. Each one has a test in the task that owns the code.

1. The process ends, and the tool server then reports the released call as left by its client. The markers must stay, and the card must stay answerable. Test in Task 4.
2. The user clicks Cancel on the card of a released session. The session must leave the waiting state. It must not stay in `waiting_for_input` with no process. Tests in Task 8.
3. A phone answer arrives while the project has no open window. The answer must start a turn. Test in Task 7.
4. The owner changes the setting to Never while a question waits. That question must not release. Test in Task 3.
5. Two questions wait in one turn, and the user answers one. The other must still release after its own full wait. Test in Task 3.

## Calls that this plan adds to the spec

The spec leaves these points to the builder. The plan decides them. The owner can change each one.

1. The release uses the Stop teardown (option 1 of the spec). Task 1 tests that choice against the real SDK before any product code.
2. A released call never returns a tool result. The tool server library drops the call when its connection closes (`node_modules/@modelcontextprotocol/sdk/dist/esm/shared/protocol.js:252`).
3. The "released" state is a mark in memory, in `waitRelease.ts`. The session keeps its entry in the session state manager with the status `waiting_for_input`. So the 5-minute sweep, the queue hold and the tray see a session that waits, with no change to them.
4. A failed check starts the timer again for the full time.
5. Cancel on the card of a released session sets the session to idle. The spec does not name Cancel.
6. The late-answer step runs for each question answer that finds no live waiter, also after a Stop. The desktop card works this way today.
7. A phone or parent answer starts its turn through the project window. With no window, the answer goes through the message queue with the drive reason `send-now`.
8. The setting has one help sentence below its title.
9. One limit stays as today: a parent session cannot answer a `PromptForUserInput` form.
10. A parent-session late answer applies only to `claude-code` sessions (spec rule 1).

## File Structure

| File | Change | Responsibility |
|:--|:--|:--|
| `packages/runtime/src/ai/server/providers/ClaudeCodeProvider.ts` | Modify | Facts for the check, and the close with no Stop count |
| `packages/electron/src/main/services/ai/waitRelease.ts` | Create | Timer, check, release, "released" mark, unwind signal |
| `packages/electron/src/main/services/ai/waitReleaseWiring.ts` | Create | Connects `waitRelease.ts` to the setting, the provider and the session state |
| `packages/electron/src/main/mcp/tools/interactivePromptAbandonment.ts` | Modify | The settle reason `wait-released` |
| `packages/electron/src/main/mcp/tools/askUserQuestionHandler.ts` | Modify | Registers the question wait, and settles a released call |
| `packages/electron/src/main/mcp/tools/interactiveToolHandlers.ts` | Modify | The same for `PromptForUserInput` |
| `packages/electron/src/main/services/ai/MessageStreamingHandler.ts` | Modify | A released turn has no turn-end effect |
| `packages/electron/src/main/services/ai/AIService.ts` | Modify | Queue hook, Stop, parent answers, wiring calls |
| `packages/electron/src/main/services/ai/requestUserInputOrphanedAnswer.ts` | Modify | The shared late-answer step |
| `packages/electron/src/main/services/ai/ipc/registerAskUserQuestionAnswerHandler.ts` | Modify | The desktop card uses the shared step |
| `packages/electron/src/main/services/ai/ipc/registerInteractivePromptHandlers.ts` | Modify | Drive reason, and Cancel on a released card |
| `packages/electron/src/main/services/ai/MobilePromptDelivery.ts` | Modify | Phone and voice answers use the shared step |
| `packages/electron/src/shared/settings/keys.ts` | Modify | The key `ai.waitReleaseMinutes` |
| `packages/electron/src/renderer/components/Settings/AgentFeaturesPanel.tsx` | Modify | The setting control |
| `docs/FEATURE_INVENTORY.md`, `CHANGELOG.md` | Modify | Product records |

Task order:

| Task | Needs |
|:--|:--|
| 1 Spike | Nothing |
| 2 Provider | 1 |
| 3 `waitRelease.ts` | 2 (the facts type) |
| 4 Question handlers | 3 |
| 5 Turn-end guards | 3 |
| 6 Late answers, desktop | 3 |
| 7 Late answers, phone and parent | 6 |
| 8 Stop and Cancel | 3, 7 |
| 9 Setting and wiring | 2, 3, 7 |
| 10 Records, gate, live check | All |

Until Task 9, no timer starts in the app, because nothing calls the wiring.

## Before Task 1

- [x] Create the branch `feat/session-wait-memory` in a new worktree from the current local `main`, with the `superpowers:using-git-worktrees` skill. Done: the worktree `nimbalyst-wait-release` is on `feat/session-wait-memory`.
- [x] Bring the design and this plan into the branch. Done: the worktree `nimbalyst-wait-release` on `feat/session-wait-memory` already holds the docs commits, so no cherry-pick is needed.
- [x] Run `pnpm install` in the worktree. Call `get_environment_info` before the first code change. Done.

---

### Task 1: Spike: the Stop teardown closes the process with no model step

The plan depends on option 1 of the spec. If a check in this task fails, stop and report to the lead. Do not start Task 2.

**Files:**
- Create: `.tmp/wait-release-probe.mjs`. The folder `.tmp/` is in `.gitignore`. Do not commit the probe.
- Modify: this plan, the "Spike result" block at the end of this task.

**Libraries:** `@anthropic-ai/claude-agent-sdk` (`query`), `@modelcontextprotocol/sdk` (`McpServer` and `StreamableHTTPServerTransport`), Node `http` and `child_process`. Hand-written: nothing.

**Interfaces:**
- Consumes: nothing.
- Produces: the result block. Tasks 2 to 9 assume that checks A to D pass.

- [ ] **Step 1: Read the teardown that the probe copies**

Read `abort()` in `packages/runtime/src/ai/server/providers/ClaudeCodeProvider.ts` (`rg -n "^  abort\(\): void"`), the base class `abort()` that it calls, and `endTurn`. List each call that reaches the SDK: the abort of the `AbortController` in the query options, and the end of the prompt stream. Read `INTERACTIVE_TOOL_TIMEOUT_SEC` in `packages/runtime/src/ai/server/services/McpConfigService.ts` and the watchdog line in `packages/runtime/src/ai/server/providers/claudeCode/sdkOptionsBuilder.ts`. The probe gives its MCP server entry the same values.

- [ ] **Step 2: Write the probe**

The probe takes one argument, the wait in seconds (`W`). It does these things in this order:

1. Start an HTTP MCP server on `127.0.0.1` with one tool, `ask`, that takes a `question` string. The tool never returns. It sends a progress notification each 60 seconds when the request has a `progressToken`, as `packages/electron/src/main/mcp/tools/interactivePromptKeepalive.ts` does. It prints a line when `extra.signal` aborts.
2. Call `query()`. The prompt is an async generator that yields one user message and then stays open, as the provider's prompt stream does. The options hold an `abortController`, the `probe` MCP server with the values from step 1, `allowedTools: ['mcp__probe__ask']` and `cwd` set to a new folder from `mktemp -d`. The user message is: `Remember the code word PELICAN-42. Then call the tool mcp__probe__ask one time with the question "Pick one". Write no other text.`
3. Read the messages. At the `assistant` message that holds the `tool_use` for `mcp__probe__ask`, store the `session_id`. After `W` seconds, run the teardown calls from step 1 in the same order. Store that moment as the release time.
4. Read until the iterator ends. Store each message with its arrival time. Then run `pgrep -P <probe pid>` each 200 ms until it prints nothing, for 15 seconds at most.
5. Call `query()` again with `options.resume` set to the stored session id and the prompt `[Resuming after answering a question]\n\nPick one: A\n\nReply with the code word only.` Read to the `result` message.

The probe prints `PASS` or `FAIL` for each check and exits with code 1 on a `FAIL`:

- A: no `assistant` message arrives after the release time in the first query.
- B: the iterator of the first query ends, and no child process is left within 15 seconds. Print the time from the release to the exit.
- C: the `result` of the second query has the subtype `success`, and its text holds `PELICAN-42`.
- D: the second query gives exactly 1 `result` message.
- E (a record, not a pass or fail): print each `system` message between the `tool_use` and the release with its `subtype`, `task_type`, `tool_use_id` and `is_backgrounded`. Print whether an `assistant` message arrived in that time. Print whether `extra.signal` aborted after the exit.

The probe makes a few small model calls with the owner's Claude login. It reads no key and sets no `ANTHROPIC_API_KEY`.

- [ ] **Step 3: Run the probe with a short wait**

Run: `node .tmp/wait-release-probe.mjs 5`
Expected: `PASS` for A, B, C and D, and exit code 0.

- [ ] **Step 4: Run the probe past the 120-second limit**

Run: `node .tmp/wait-release-probe.mjs 130`
Expected: `PASS` for A, B, C and D. Read the E lines. The check in Task 3 expects one of two cases: Claude Code leaves the call in flight, or Claude Code moves the call to the background as a task that carries the `tool_use_id` of the call, and the model then gets a result and writes an `assistant` message. Report to the lead before Task 3 when the E lines show another case, for example a task line with no `tool_use_id`. The check then blocks each release, which is safe and frees no memory, and rule 8 of that check needs a change.

- [ ] **Step 5: Write the result in the block below, then delete the probe**

Fill each line from the probe output. Then run `rm .tmp/wait-release-probe.mjs`.

- [ ] **Step 6: Commit**

Files: `docs/superpowers/specs/2026-12-20-session-wait-memory-plan.md`. Message: `docs: record the wait release spike result`.

#### Spike result

- Date and commit of the run: 2026-12-21, commit d82be87c8 (branch feat/session-wait-memory), `@anthropic-ai/claude-agent-sdk` 0.3.336, `@modelcontextprotocol/sdk` 1.32.2, Node v24.24.0. The probe used `model: 'haiku'` and `settingSources: []`.
- W = 5: A, B, C, D: PASS, PASS, PASS, PASS (exit code 0)
- W = 130: A, B, C, D: PASS, PASS, PASS, PASS (exit code 0)
- Time from the release to the process exit: the iterator ended 2.0 s after the release (it throws `Error: Claude Code process aborted by user`, which the provider already treats as an abort at ClaudeCodeProvider.ts:2101). No child process was left 2.5 s after the release (W = 5: 2483 ms, W = 130: 2521 ms).
- What Claude Code did at 120 seconds (E): it left the call in flight (the case the check in Task 3 expects). No `system` message of any kind arrived between the `tool_use` and the release, so no task and no background move. Only `tool_progress` messages arrived, one each 30 s. No `assistant` message arrived in that time.
- Did `extra.signal` abort after the exit: yes, about 2.0 s after the release (W = 5: 2027 ms, W = 130: 2043 ms). The MCP tool handler sees the abort, so a handler can clean up.
- Decision: option 1 of the spec holds. Tasks 2 to 9 go ahead. Note for the code: the abort makes the iterator throw an abort error instead of ending clean, and the keepalive reached the server at 60 s and 120 s (progress token 2).

---

### Task 2: Provider: the facts for the check, and the close with no Stop count

**Files:**
- Modify: `packages/runtime/src/ai/server/providers/ClaudeCodeProvider.ts` (fields near line 345, `sendMessageTurn` at 822, `abort` at 2304)
- Test: `packages/runtime/src/ai/server/providers/__tests__/ClaudeCodeProvider.taskReap.test.ts`, `ClaudeCodeProvider.chunkSequence.test.ts` and `ClaudeCodeProvider.overlappingTurns.test.ts` in the same folder

**Libraries:** existing provider code only. Hand-written: nothing new, the close reuses `abort()`.

**Interfaces:**
- Consumes: nothing from other tasks.
- Produces, all exported from `ClaudeCodeProvider.ts`:

```ts
export interface WaitReleaseFacts {
  toolCallsInFlight: number;
  runningTaskToolUseIds: Array<string | undefined>;
  pendingUserInteraction: boolean;
  teammateWork: boolean;
}
// methods of ClaudeCodeProvider
public getWaitReleaseFacts(): WaitReleaseFacts | null
public releaseWaitingTurn(): void
```

- [ ] **Step 1: Write the failing tests**

In `ClaudeCodeProvider.taskReap.test.ts`, add a `describe('ClaudeCodeProvider wait release facts')`:

```ts
type WaitInternals = {
  leadQuery: unknown;
  liveTurnState: { outstandingToolCalls: number } | null;
  activeTasks: Map<string, { taskId: string; description: string; status: string; toolUseId?: string }>;
  launchedShellsAwaitingStart: Set<string>;
};

it('reports no facts when no process lives', () => {
  expect(new ClaudeCodeProvider().getWaitReleaseFacts()).toBeNull();
});

it('reports the tool calls in flight and the tool-use id of each running task', () => {
  const provider = new ClaudeCodeProvider();
  const state = provider as unknown as WaitInternals;
  state.leadQuery = {};
  state.liveTurnState = { outstandingToolCalls: 2 };
  state.activeTasks.set('t1', { taskId: 't1', description: 'question', status: 'running', toolUseId: 'toolu_q' });
  state.activeTasks.set('t2', { taskId: 't2', description: 'done', status: 'completed', toolUseId: 'toolu_x' });
  state.launchedShellsAwaitingStart.add('b7launched');
  expect(provider.getWaitReleaseFacts()).toEqual({
    toolCallsInFlight: 2,
    runningTaskToolUseIds: ['toolu_q', undefined],
    pendingUserInteraction: false,
    teammateWork: false,
  });
});
```

In `ClaudeCodeProvider.chunkSequence.test.ts`, the test `'yields tool_call at tool_use and tool_result when the result comes back'` (line 637) holds a script of 5 items, from `INIT_CHUNK` to the `result` message. Move that array into a constant `READ_FILE_SCRIPT` above the test, use the constant in that test, and add this test after it:

```ts
it('reports a tool call in flight to the wait-release check until its result comes back', async () => {
  const { provider } = await makeProvider();
  queryMock.mockImplementation(() => scriptQuery(READ_FILE_SCRIPT));
  const inFlight: Array<number | undefined> = [];
  await runTurn(provider, 'read the file', (chunk) => {
    if (chunk.type === 'tool_call' || chunk.type === 'text') inFlight.push(provider.getWaitReleaseFacts()?.toolCallsInFlight);
  });
  expect(inFlight).toEqual([1, 0]);
  expect(provider.getWaitReleaseFacts()).toBeNull();
});
```

In the same file, turn the test `'emits a bare complete when the turn is aborted mid-stream'` (line 837) into an `it.each` over the two calls `abort` and `releaseWaitingTurn`. It runs the existing test body once for each call. Only the expectation about the stop count differs: `abort` counts one Stop, and `releaseWaitingTurn` counts none.

```ts
it.each([
  ['abort', 1],
  ['releaseWaitingTurn', 0],
] as const)('emits a bare complete and no error when %s closes the turn mid-stream', async (call, stops) => {
  // ...the existing body of the test, with `provider[call]()` in place of `provider.abort()`...
  expect(provider.getStopCount()).toBe(stopsBefore + stops);
});
```

Keep every other expectation of the existing body as it is. Read `stopsBefore` with `provider.getStopCount()` before the call.

In `ClaudeCodeProvider.overlappingTurns.test.ts`, add this test after `'counts a Stop, but not the reset Send now does on a session with no turn'` (line 304):

```ts
it('closes a waiting turn for a wait release without a Stop count', async () => {
  const provider = await makeProvider();
  const before = provider.getStopCount();
  provider.releaseWaitingTurn();
  expect(provider.getStopCount()).toBe(before);
  provider.abort();
  expect(provider.getStopCount()).toBe(before + 1);
});
```

- [ ] **Step 2: Run the tests to verify that they fail**

Run each file: `pnpm exec vitest --run packages/runtime/src/ai/server/providers/__tests__/ClaudeCodeProvider.taskReap.test.ts`, then the same command for `ClaudeCodeProvider.chunkSequence.test.ts` and `ClaudeCodeProvider.overlappingTurns.test.ts`.
Expected: the new tests FAIL with "getWaitReleaseFacts is not a function" or "releaseWaitingTurn is not a function". Each other test passes.

- [ ] **Step 3: Implement**

- Export `WaitReleaseFacts` from `ClaudeCodeProvider.ts`.
- Add the field `private liveTurnState: { outstandingToolCalls: number } | null = null;`. In `sendMessageTurn`, set it to `state` in the line after `createTurnState(...)` (line 835). In the `finally` of `sendMessageTurn` (line 2157), set it to `null` only when it still holds this turn's `state`.
- `getWaitReleaseFacts()` returns `null` when `this.leadQuery` is `null`. Else:
  - `toolCallsInFlight`: `this.liveTurnState?.outstandingToolCalls ?? 0`.
  - `runningTaskToolUseIds`: the `toolUseId` of each task in `this.activeTasks` with the status `running`, then one `undefined` for each entry of `this.launchedShellsAwaitingStart`.
  - `pendingUserInteraction`: `this.hasPendingUserInteraction()`.
  - `teammateWork`: `this.hasActiveTeammates() || this.teammateIdleMessagePending || this.adoptionPending`.
- `releaseWaitingTurn()` sets `this.abortIsTurnlessInterrupt = true`, calls `this.abort()` and sets the flag back to `false` in a `finally`. `interruptCurrentTurn` uses the same flag in the same way at line 2466.

- [ ] **Step 4: Run the tests to verify that they pass**

Run the three commands of step 2. Expected: PASS for each file.

- [ ] **Step 5: Commit**

Files: the provider file and the three test files. Message: `feat: Claude Code provider reports wait facts and closes a waiting turn without a Stop count`.

---

### Task 3: `waitRelease.ts`: timer, check, release and mark

**Files:**
- Create: `packages/electron/src/main/services/ai/waitRelease.ts`
- Test: `packages/electron/src/main/services/ai/__tests__/waitRelease.test.ts` (new: no test file covers this module)

**Libraries:** Node `setTimeout` and `Promise`, vitest fake timers. Hand-written: the check and the timer loop, because no library holds Nimbalyst's release rules.

**Interfaces:**
- Consumes: `import type { WaitReleaseFacts } from '@nimbalyst/runtime/ai/server/providers/ClaudeCodeProvider'` (Task 2), and `countLiveInteractivePrompts(sessionKey: string): number` from `../../mcp/tools/interactivePromptLiveness`. The module imports nothing else, so each handler test can load it with no new mock.
- Produces:

```ts
export interface WaitReleaseBlocker { reason: string; retry: boolean }
export interface WaitReleaseCheckInput {
  minutes: number;
  facts: WaitReleaseFacts | null;
  waitToolUseIds: string[];
  livePromptCount: number;
  youngestWaitMs: number;
}
export interface WaitReleaseDeps {
  minutes: () => number;
  facts: (sessionId: string) => WaitReleaseFacts | null;
  closeProcess: (sessionId: string) => void;
  setNotStreaming: (sessionId: string) => void;
  setIdle: (sessionId: string) => Promise<void>;
  log: (line: string) => void;
}
export const WAIT_RELEASE_SETTLE_TIMEOUT_MS = 10_000;
export function waitReleaseBlocker(input: WaitReleaseCheckInput): WaitReleaseBlocker | null
export function configureWaitRelease(deps: WaitReleaseDeps | null): void
export function registerReleasableWait(sessionId: string, toolUseId: string, settleAsReleased: () => void): () => void
export function isWaitReleased(sessionId: string): boolean
export function clearWaitReleased(sessionId: string): void
export function noteReleasedTurnUnwound(sessionId: string): void
export function whenWaitReleaseSettles(sessionId: string): Promise<void>
export function endReleasedWait(sessionId: string): Promise<boolean>
export function resetWaitRelease(): void
```

- [ ] **Step 1: Write the failing tests**

```ts
// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearLiveInteractivePrompt, noteLiveInteractivePrompt } from '../../../mcp/tools/interactivePromptLiveness';
import {
  clearWaitReleased, configureWaitRelease, endReleasedWait, isWaitReleased, noteReleasedTurnUnwound,
  registerReleasableWait, resetWaitRelease, waitReleaseBlocker, whenWaitReleaseSettles, WAIT_RELEASE_SETTLE_TIMEOUT_MS,
} from '../waitRelease';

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
```

- [ ] **Step 2: Run the test to verify that it fails**

Run: `pnpm exec vitest --run packages/electron/src/main/services/ai/__tests__/waitRelease.test.ts`
Expected: FAIL, the module `../waitRelease` does not exist.

- [ ] **Step 3: Implement `waitRelease.ts` with the signatures above**

`waitReleaseBlocker` returns the first rule that matches, in this order:

| Order | Condition | `retry` |
|--:|:--|:--|
| 1 | `minutes` is 0 | `false` |
| 2 | `facts` is `null` | `false` |
| 3 | `waitToolUseIds` is empty | `false` |
| 4 | `livePromptCount` differs from the length of `waitToolUseIds` | `true` |
| 5 | `facts.pendingUserInteraction` | `true` |
| 6 | `facts.teammateWork` | `true` |
| 7 | An entry of `facts.runningTaskToolUseIds` is not in `waitToolUseIds` | `true` |
| 8 | `facts.toolCallsInFlight` differs from the length of `waitToolUseIds` (all question waits) | `true` |
| 9 | `youngestWaitMs` is below `minutes * 60_000` | `true` |

Rule 8 counts all question waits, also a question that Claude Code moved to the background. The provider keeps such a call counted as outstanding: `ClaudeCodeProvider.ts:1703` `if (isBackgroundAck) break;` runs before the decrement of `outstandingToolCalls`. Rule 7 stays: a running task blocks the release when its tool-use id is not in `waitToolUseIds`.

The rest of the module:

- `registerReleasableWait` stores the wait with its start time and starts a timer of `deps.minutes() * 60_000` ms. It starts no timer when the module has no deps or when the value is 0. The function that it returns stops the timer and removes the wait.
- At the end of a timer, the module reads `deps.minutes()` and `deps.facts(sessionId)` again and calls `waitReleaseBlocker` with the ids of the session's waits, `countLiveInteractivePrompts(sessionId)` and the time that the newest wait has run. With no blocker it releases. With a blocker that has `retry: true` it starts the timer of that wait again, for the full time. With `retry: false` it does nothing more.
- The release does these steps in one synchronous block, in this order: call `deps.closeProcess(sessionId)`; set the mark; call `deps.setNotStreaming(sessionId)`; remove each wait of the session and stop its timer; call each `settleAsReleased`; call `deps.log` with `[WaitRelease] Released session ${sessionId} after ${n} minutes`, where `n` is the rounded time that the oldest wait has run. When `closeProcess` throws, the release sets no mark, calls no hook, writes the error with `deps.log`, and starts the timer again.
- Each release starts one unwind wait for its session. `noteReleasedTurnUnwound`, `clearWaitReleased` and `endReleasedWait` each end that wait.
- `whenWaitReleaseSettles` resolves at once when the session has no unwind wait. Else it resolves when that wait ends, or after `WAIT_RELEASE_SETTLE_TIMEOUT_MS`. It starts its timeout only inside the call, and it stops that timeout when the wait ends first.
- `endReleasedWait` returns `false` for a session with no mark. Else it clears the mark, awaits `deps.setIdle(sessionId)` and returns `true`.
- `resetWaitRelease` stops each timer and clears each wait, each mark and the deps.

- [ ] **Step 4: Run the test to verify that it passes**

Run the command of step 2. Expected: PASS.

- [ ] **Step 5: Commit**

Files: `waitRelease.ts` and `waitRelease.test.ts`. Message: `feat: wait release module with the timer, the check and the released mark`.

---

### Task 4: Question handlers: the settle reason `wait-released`

**Files:**
- Modify: `packages/electron/src/main/mcp/tools/interactivePromptAbandonment.ts`
- Modify: `packages/electron/src/main/mcp/tools/askUserQuestionHandler.ts` (the wait starts at line 231, `settle` at 239)
- Modify: `packages/electron/src/main/mcp/tools/interactiveToolHandlers.ts` (`handleRequestUserInput`: the wait starts at line 1509, `settle` at 1516)
- Test: `packages/electron/src/main/mcp/__tests__/interactivePromptCallLifecycle.test.ts`

**Libraries:** existing handler code. Hand-written: nothing.

**Interfaces:**
- Consumes: `registerReleasableWait(sessionId, toolUseId, settleAsReleased): () => void`, and for the tests `configureWaitRelease`, `isWaitReleased` and `resetWaitRelease` (Task 3).
- Produces: `InteractivePromptSettleReason` gains the member `'wait-released'`. A settle with that reason takes the waiter down and does nothing else.

- [ ] **Step 1: Write the failing tests**

In `describe('shouldTerminalizePrompt')`:

```ts
it('leaves a released question answerable', () => {
  expect(shouldTerminalizePrompt({ kind: 'ask_user_question', reason: 'wait-released' })).toBe(false);
  expect(shouldTerminalizePrompt({ kind: 'request_user_input', reason: 'wait-released' })).toBe(false);
});
```

A new `describe('wait release of an SDK question')` in the same file. Import `handleRequestUserInput` from `'../tools/interactiveToolHandlers'`, `countPendingInteractiveWaiters` from `'../tools/interactivePromptFallback'` and the three functions from `'../../services/ai/waitRelease'`. No test drives `handleRequestUserInput` today, so the file needs two more mocks for it:

- Add `resolveRequestUserInputPromptTargets: (id: string) => ({ promptId: id, waiterPromptIds: [id] })` to the `'../tools/codexToolCallResolver'` mock of the file.
- Add `vi.mock('../../services/NotificationService', () => ({ notificationService: { showBlockedNotification: vi.fn() } }));`.

If the form tool needs one more module, add the narrowest mock for it. The form call passes `undefined` as the workspace path, so the tool looks for no window.

```ts
const questions = { questions: [{ header: 'Choice', question: 'Select', options: [{ label: 'A', description: 'Option A' }] }] };
const QUIET = { toolCallsInFlight: 1, runningTaskToolUseIds: [], pendingUserInteraction: false, teammateWork: false };
const closeProcess = vi.fn();
const arm = () => configureWaitRelease({
  minutes: () => 5, facts: () => QUIET, closeProcess,
  setNotStreaming: vi.fn(), setIdle: vi.fn(async () => {}), log: vi.fn(),
});
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

it.each([
  ['AskUserQuestion', (sessionId: string, extra: object) => handleAskUserQuestion(questions, sessionId, { params: { _meta: { toolUseId: 'q1' } } }, extra as never), 'ask-user-question-response', 'ai:askUserQuestionAnswered'],
  ['PromptForUserInput', (sessionId: string, extra: object) => handleRequestUserInput({ fields: [{ type: 'confirm', id: 'ok', label: 'Proceed?' }] }, sessionId, undefined, { params: { _meta: { toolUseId: 'q1' } } }, extra as never), 'request-user-input-response', 'ai:requestUserInputResolved'],
] as const)('%s: a release takes the waiter down and keeps each "waits" marker', async (_tool, ask, channel, resolvedEvent) => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const ipc = ipcMain as unknown as EventEmitter;
  const sessionId = `released-${channel}`;
  const controller = new AbortController();
  const sent: string[] = [];
  seams.cli = false;
  seams.windows = [{ isDestroyed: () => false, webContents: { send: (name) => { sent.push(name); } } }];
  arm();
  let returned = false;
  void ask(sessionId, { signal: controller.signal, sendNotification: vi.fn(async () => {}) }).then(() => { returned = true; });
  try {
    await tick();
    expect(countLiveInteractivePrompts(sessionId)).toBe(1);
    vi.advanceTimersByTime(5 * 60_000);
    await tick();
    expect(isWaitReleased(sessionId)).toBe(true);
    expect(countLiveInteractivePrompts(sessionId)).toBe(0);
    expect(ipc.listenerCount(`${channel}:${sessionId}:q1`)).toBe(0);
    // Only the form tool counts a pending waiter (`notePendingInteractiveWaiter`). The count must be back to 0.
    if (channel === 'request-user-input-response') expect(countPendingInteractiveWaiters(sessionId)).toBe(0);
    // Review Focus 1: the process ends, and the tool server then reports the call as left.
    controller.abort();
    await tick();
    expect(returned).toBe(false);
    expect(seams.pending.mock.calls.filter(args => args[0] === sessionId && args[1] === false)).toEqual([]);
    expect(sent).not.toContain(resolvedEvent);
    expect(seams.persistResult).not.toHaveBeenCalled();
    expect(seams.activity.mock.calls.filter(([change]) => change?.status === 'running')).toEqual([]);
  } finally {
    resetWaitRelease();
    seams.cli = true;
    seams.windows = [];
    ipc.removeAllListeners();
  }
});

it('continues the same turn when the answer comes before the end of the timer', async () => { // spec test 3
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const ipc = ipcMain as unknown as EventEmitter;
  const sessionId = 'answered-in-time';
  seams.cli = false;
  arm();
  const result = handleAskUserQuestion(questions, sessionId, { params: { _meta: { toolUseId: 'q1' } } });
  try {
    await tick();
    vi.advanceTimersByTime(60_000);
    ipc.emit(`ask-user-question-response:${sessionId}:q1`, null, { answers: { Choice: 'A' }, respondedBy: 'desktop' });
    expect((await result).isError).not.toBe(true);
    vi.advanceTimersByTime(60 * 60_000);
    expect(closeProcess).not.toHaveBeenCalled();
    expect(isWaitReleased(sessionId)).toBe(false);
  } finally {
    resetWaitRelease();
    seams.cli = true;
    ipc.removeAllListeners();
  }
});

it('starts no release timer for a claude-code-cli session', async () => { // rule 1
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const controller = new AbortController();
  const sessionId = 'cli-question';
  seams.cli = true;
  seams.active = true;
  arm();
  const result = handleAskUserQuestion(questions, sessionId, { params: { _meta: { toolUseId: 'q1' } } }, { signal: controller.signal, sendNotification: vi.fn(async () => {}) });
  try {
    await tick();
    vi.advanceTimersByTime(60 * 60_000);
    expect(closeProcess).not.toHaveBeenCalled();
  } finally {
    controller.abort();
    await result;
    resetWaitRelease();
  }
});
```

- [ ] **Step 2: Run the test to verify that it fails**

Run: `pnpm exec vitest --run packages/electron/src/main/mcp/__tests__/interactivePromptCallLifecycle.test.ts`
Expected: the two release tests FAIL at `expect(isWaitReleased(sessionId)).toBe(true)`, because no handler registers a wait. The other new tests and each old test pass.

- [ ] **Step 3: Implement**

- `interactivePromptAbandonment.ts`: add `'wait-released'` to `InteractivePromptSettleReason`. Leave `shouldTerminalizePrompt` as it is: it returns `false` for this reason on both question kinds.
- In each of the two handlers, inside the promise and after `settle` exists: when `sessionId` is set and the session is not a CLI session, call `registerReleasableWait(sessionId, <the tool-use id of the call>, () => { void settle({ cancelled: true }, 'wait-release', 'wait-released'); })` and keep the function that it returns. The id is `questionId` in `askUserQuestionHandler.ts` and `promptId` in `interactiveToolHandlers.ts`.
- In each `settle`: call the kept function for every reason. For the reason `'wait-released'`, do the teardown of the waiter (the keepalive detach, `clearPendingInteractiveWaiter(sessionKey)`, the turn unregistration, the liveness clear, the IPC listeners, the poll timer) and then return. In the form tool, the `wait-released` path returns only after `detachCall?.()` and `clearPendingInteractiveWaiter(sessionKey)` have run: they sit at the top of `settle` today (`interactiveToolHandlers.ts:1523-1524`). It returns before the marker writes and before `resolve`. The form tool has no turn unregistration. Do not call `setSessionPendingPrompt(sessionId, false)`, do not send `ai:askUserQuestionAnswered` or `ai:requestUserInputResolved`, do not call `applyInteractivePromptSettleTurnState`, and do not call `resolve`.
- The form tool's `settle` writes these markers for each other reason today, also for `client-abandoned`. Do not change that. Only `wait-released` skips them.

- [ ] **Step 4: Run the test to verify that it passes**

Run the command of step 2. Expected: PASS. Then run `pnpm exec vitest --run packages/electron/src/main/mcp/__tests__/mcpPromptBlocksIdleWake.test.ts packages/electron/src/main/mcp/__tests__/requestUserInputLifecycle.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit**

Files: the three source files and the test file. Message: `feat: a released question call comes down and keeps its card and its waits markers`.

---

### Task 5: A release is not a turn end

**Files:**
- Modify: `packages/electron/src/main/services/ai/MessageStreamingHandler.ts` (listeners at 1330 and 1362, turn start at 1429, `complete` branch at 2829 to 2872, settle check after the loop at 3043, sync publish at 3093, catch path at 3103 to 3231, `finally` at 3232)
- Modify: `packages/electron/src/main/services/ai/AIService.ts` (the `isLeadTurnPending` hook at line 1227)
- Test: `packages/electron/src/main/services/ai/__tests__/MessageStreamingHandler.opencodeModel.test.ts` and `harnessStop.test.ts` in the same folder

**Libraries:** existing code. Hand-written: nothing.

**Interfaces:**
- Consumes: `isWaitReleased(sessionId): boolean`, `clearWaitReleased(sessionId): void`, `noteReleasedTurnUnwound(sessionId): void` (Task 3).
- Produces: no new name. After this task a turn that ends while its session has the mark runs no turn-end effect.

- [ ] **Step 1: Write the failing tests**

In `MessageStreamingHandler.opencodeModel.test.ts`: add `released: new Set<string>()`, `unwound: vi.fn()`, `tryDispatch: vi.fn(async () => false)` and `requestQueueDrive: vi.fn()` to the hoisted `mocks`. In `runTurn`, use `mocks.tryDispatch` and `mocks.requestQueueDrive` in place of the two inline spies. Import `shouldSettleUnterminatedTurn` from `'../sessionSettlePolicy'`: the file already mocks that module. Add this mock:

```ts
vi.mock('../waitRelease', () => ({
  isWaitReleased: (id: string) => mocks.released.has(id),
  clearWaitReleased: (id: string) => { mocks.released.delete(id); },
  noteReleasedTurnUnwound: mocks.unwound,
}));
```

Then add:

```ts
describe('a wait release is not a turn end', () => {
  const ID = 'released-session';
  const complete = { type: 'complete', isComplete: true, usage: { input_tokens: 100, output_tokens: 10 } };
  /** Marks the session as released while its turn runs, then reports that background work ended */
  class ReleasedProvider extends RecordingProvider {
    async *sendMessage(): AsyncGenerator<Record<string, unknown>> {
      mocks.released.add(ID);
      // Both listeners end an active session at once when no guard stops them.
      mocks.stateManager.isSessionActive.mockReturnValue(true);
      this.emit('subagents:drainSettled', { sessionId: ID });
      this.emit('teammates:allCompleted', { sessionId: ID });
      mocks.stateManager.isSessionActive.mockReturnValue(false);
      yield* super.sendMessage();
    }
  }
  class ThrowingReleasedProvider extends ReleasedProvider {
    async *sendMessage(): AsyncGenerator<Record<string, unknown>> {
      yield* super.sendMessage();
      throw new Error('stream closed');
    }
  }
  const turn = (provider: RecordingProvider) => runTurn({
    session: openCodeSession({ id: ID, provider: 'claude-code', tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextWindow: 200000 } }),
    provider, sessionManager: { updateSessionTokenUsage: vi.fn() },
  });
  const expectNoTurnEnd = () => {
    expect(mocks.stateManager.endSession).not.toHaveBeenCalled(); // no session:completed
    expect(mocks.stateManager.updateActivity).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'error' })); // no session:error
    expect(mocks.tryDispatch).not.toHaveBeenCalled(); // spec test 12
    expect(mocks.requestQueueDrive).not.toHaveBeenCalled();
    expect(mocks.pushChange.mock.calls.filter(([, change]) => change?.metadata?.hasPendingPrompt === false)).toEqual([]);
    expect(mocks.unwound).toHaveBeenCalledWith(ID);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.released.clear();
    mocks.providerFactory.getProvider.mockReturnValue(null);
    vi.mocked(resolveClaudeCodeParentContextWindow).mockReturnValue(200000);
    mocks.pushChange.mockImplementation(async () => ({ published: true }));
  });

  it('runs no turn-end effect when the released turn completes', async () => { // spec tests 10, 11, 12
    await turn(new ReleasedProvider([complete]));
    expectNoTurnEnd();
  });

  it('runs no turn-end effect when the released turn throws', async () => {
    await turn(new ThrowingReleasedProvider([complete])).catch(() => undefined);
    expectNoTurnEnd();
  });

  it('runs no turn-end effect when the released turn ends on an error chunk', async () => {
    vi.mocked(shouldSettleUnterminatedTurn).mockReturnValue(true);
    try {
      await turn(new ReleasedProvider([{ type: 'error', error: 'aborted' }]));
      expectNoTurnEnd();
    } finally {
      vi.mocked(shouldSettleUnterminatedTurn).mockReturnValue(false);
    }
  });

  it('clears the mark at the next turn start, and that turn ends in the normal way', async () => {
    mocks.released.add(ID);
    await turn(new RecordingProvider([complete]));
    expect(mocks.released.has(ID)).toBe(false);
    expect(mocks.stateManager.endSession).toHaveBeenCalledWith(ID);
    expect(mocks.unwound).not.toHaveBeenCalled();
  });
});
```

In `harnessStop.test.ts`: add `released: new Set<string>()` to the hoisted `mocks`, clear it in `beforeEach`, and add this mock:

```ts
vi.mock('../waitRelease', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../waitRelease')>()),
  isWaitReleased: (id: string) => mocks.released.has(id),
}));
```

Then add after test 12:

```ts
it('13 a released session keeps the queue chain closed after its turn', async () => {
  const ai = Object.create(AIService.prototype);
  await ai.tryDispatchNextQueuedPrompt('s1', '/workspace', null, 'test');
  const [options] = mocks.dispatch.mock.calls[0] as unknown as [{ isLeadTurnPending: () => boolean }];
  expect(options.isLeadTurnPending()).toBe(false);
  mocks.released.add('s1');
  expect(options.isLeadTurnPending()).toBe(true);
});
```

The dispatcher test `queuedPromptDispatcher.test.ts` already proves that `isLeadTurnPending: () => true` stops the chain, the chain-settled hook and the parent wake (line 715).

- [ ] **Step 2: Run the tests to verify that they fail**

Run: `pnpm exec vitest --run packages/electron/src/main/services/ai/__tests__/MessageStreamingHandler.opencodeModel.test.ts`, then the same command for `harnessStop.test.ts`.
Expected: the three "no turn-end effect" tests FAIL at `endSession`. The "clears the mark" test FAILS at `mocks.released.has(ID)`. Test 13 FAILS at the last line. Each old test passes.

- [ ] **Step 3: Implement**

In `MessageStreamingHandler.ts`:

- Turn start: call `clearWaitReleased(session.id)` in the line before `stateManager.startSession(...)` (line 1429).
- `complete` branch: read `const waitReleased = isWaitReleased(session.id);` once, before the queue block at line 2829. Add `!waitReleased &&` to the `if` that dispatches the queue and to the `else if` that asks for a `drain-follow-up` drive. Add `waitReleased ||` to the `if` that defers `endSession`. A released turn then takes the "defer" side: no `endSession`, no sound, no notification, no push.
- Settle check after the loop (line 3043): add `!isWaitReleased(session.id) &&` before `shouldSettleUnterminatedTurn(...)`. A released turn that ends on an error chunk then gets no error status and no `endSession`.
- Sync publish after the loop (line 3093): skip `publishTurnNotExecuting` when `isWaitReleased(session.id)` is true. That call tells the phone that the session has no open prompt.
- Catch path (lines 3103 to 3231): when `isWaitReleased(session.id)` is true, skip the `status: 'error'` write, the queue dispatch, `endSession` and the direct sync push. Keep the log and the rethrow.
- Both listeners, `onTeammatesAllCompleted` (line 1330) and `onSubagentsDrainSettled` (line 1362): return at the top when `isWaitReleased(data.sessionId)` is true.
- `finally` (line 3232): call `noteReleasedTurnUnwound(session.id)` when `isWaitReleased(session.id)` is true.

In `AIService.ts`, line 1227: `isLeadTurnPending: () => isLeadTurnPending(sessionId) || isWaitReleased(sessionId)`.

- [ ] **Step 4: Run the tests to verify that they pass**

Run the two commands of step 2. Expected: PASS. Then run `pnpm exec vitest --run packages/electron/src/main/services/ai/__tests__/MessageStreamingHandler.externalOwnership.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit**

Files: the two source files and the two test files. Message: `feat: a wait release runs no turn-end effect`.

---

### Task 6: Late answers: one shared step, used by the desktop card

**Files:**
- Modify: `packages/electron/src/main/services/ai/requestUserInputOrphanedAnswer.ts`
- Modify: `packages/electron/src/main/services/ai/ipc/registerAskUserQuestionAnswerHandler.ts` (the branch at lines 185 to 285)
- Modify: `packages/electron/src/main/services/ai/ipc/registerInteractivePromptHandlers.ts` (the configure call at line 37)
- Test: `packages/electron/src/main/services/ai/__tests__/questionAnswerRouting.test.ts`

**Libraries:** existing code: `persistInteractivePromptTerminalResult`, `hasTerminalizedAskUserQuestion`, `hasPersistedTerminalResult`, `queueAnswerUntilTurnEnds`, `shouldQueueAnswerUntilTurnEnds`. Hand-written: nothing. The step moves the desktop code and adds one await.

**Interfaces:**
- Consumes: `whenWaitReleaseSettles(sessionId): Promise<void>` (Task 3).
- Produces, all exported from `requestUserInputOrphanedAnswer.ts`:

```ts
export type LateAnswerDriveReason = 'session-idle' | 'send-now';
export function configureRequestUserInputResume(
  value: ResumeSessionWithAnswer,
  publish?: (sessionId: string) => Promise<void>,
  drive?: (sessionId: string, workspacePath: string, reason?: LateAnswerDriveReason) => Promise<unknown>,
): void
export function configureLateAnswerWindow(find: ((workspacePath: string) => Electron.BrowserWindow | null | undefined) | null): void
export function hasTerminalResult(sessionId: string, promptId: string): Promise<boolean>
export function startLateAnswerTurn(args: {
  sessionId: string;
  workspacePath: string | undefined;
  promptId: string;
  message: string;
  event?: Electron.IpcMainInvokeEvent;
}): Promise<void>
export function resumeWithLateAskUserQuestionAnswer(args: {
  sessionId: string;
  questionId: string;
  answers: Record<string, string>;
  session: { provider: string; workspacePath?: string };
  event?: Electron.IpcMainInvokeEvent;
}): Promise<'resumed' | 'already-answered' | 'saved'>
```

`settleOrphanedRequestUserInput` keeps its name. Its `event` argument becomes optional.

- [ ] **Step 1: Write the tests**

In `questionAnswerRouting.test.ts`: import `configureWaitRelease`, `noteReleasedTurnUnwound`, `registerReleasableWait` and `resetWaitRelease` from `'../waitRelease'`, add `afterEach` to the vitest import, and add `afterEach(() => resetWaitRelease())`. Change the existing assertion `expect(drive).toHaveBeenCalledWith(sid, '/ws')` (line 233) to `expect(drive).toHaveBeenCalledWith(sid, '/ws', 'session-idle')`: the shared step always names the drive reason. Change the helper `answerQuestion` so that it also configures the shared step in the way the app does:

```ts
const answerQuestion = (sendMessageHandler: (...args: unknown[]) => unknown, questionId: string) => {
  configureRequestUserInputResume(
    async ({ event, sessionId, workspacePath, message }) => sendMessageHandler(event, message, { promptOrigin: 'interactive-question' }, sessionId, workspacePath),
    vi.fn(async () => {}),
    drive,
  );
  registerAskUserQuestionAnswerHandler({ sendMessageHandler, publishQueueStateToSync: vi.fn(async () => {}), driveQueuedPrompts: drive } as any);
  return h.handlers.get('claude-code:answer-question')!({}, { questionId, answers: { Q: 'stale' }, sessionId: sid });
};

/** Releases the wait of the current session through the real module, with fakes for the app side */
function releaseSession() {
  const setIdle = vi.fn(async () => {});
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  configureWaitRelease({
    minutes: () => 5,
    facts: () => ({ toolCallsInFlight: 1, runningTaskToolUseIds: [], pendingUserInteraction: false, teammateWork: false }),
    closeProcess: vi.fn(), setNotStreaming: vi.fn(), setIdle, log: vi.fn(),
  });
  noteLiveInteractivePrompt(sid);
  registerReleasableWait(sid, 'toolu_q', () => clearLiveInteractivePrompt(sid));
  vi.advanceTimersByTime(5 * 60_000);
  vi.useRealTimers();
  return { setIdle };
}

describe('a late answer on a released session', () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('starts one new turn with the question and the answer, and refuses a second click', async () => { // spec tests 5 and 6
    // No unwind signal comes here: the provider reports no turn, so the answer must not wait for one.
    releaseSession();
    const sendMessageHandler = vi.fn();
    expect(await answerQuestion(sendMessageHandler, 'toolu_q')).toEqual({ success: true });
    await settle();
    expect(sendMessageHandler).toHaveBeenCalledTimes(1);
    expect(sendMessageHandler).toHaveBeenCalledWith(expect.anything(), '[Resuming after answering a question]\n\nQ: stale', { promptOrigin: 'interactive-question' }, sid, '/ws');
    expect(h.rows).toEqual([expect.objectContaining({ toolUseId: 'toolu_q' })]);
    expect(h.queued.size).toBe(0);
    expect(await answerQuestion(sendMessageHandler, 'toolu_q')).toEqual({ success: false, alreadyAnswered: true, error: 'Question already answered' });
    await settle();
    expect(sendMessageHandler).toHaveBeenCalledTimes(1);
  });

  it('holds an answer that arrives while the release unwinds, then starts exactly one turn', async () => { // spec test 7
    releaseSession();
    h.providerInstance = { isLeadBusy: () => true };
    const sendMessageHandler = vi.fn();
    const answered = answerQuestion(sendMessageHandler, 'toolu_q');
    await settle();
    expect(sendMessageHandler).not.toHaveBeenCalled();
    expect(h.queued.size).toBe(0);
    h.providerInstance = undefined;
    noteReleasedTurnUnwound(sid);
    expect(await answered).toEqual({ success: true });
    await settle();
    expect(sendMessageHandler).toHaveBeenCalledTimes(1);
    expect(h.queued.size).toBe(0);
  });
});
```

The first test pins behavior that exists today, and it passes before the change. The second test fails first.

- [ ] **Step 2: Run the test to verify the failure**

Run: `pnpm exec vitest --run packages/electron/src/main/services/ai/__tests__/questionAnswerRouting.test.ts`
Expected: the second new test FAILS at `expect(h.queued.size).toBe(0)`, because the handler queues the answer while the old turn unwinds. Each other test passes.

- [ ] **Step 3: Implement**

- `hasTerminalResult` is `hasTerminalizedAskUserQuestion(sessionId, promptId) || (await hasPersistedTerminalResult(sessionId, promptId))`.
- `startLateAnswerTurn` does these steps in this order:
  1. When `isLeadTurnPending(sessionId)` is true, `await whenWaitReleaseSettles(sessionId)`: the old turn of a released session can still unwind. Do not wait when the provider reports no turn. A release of a turn that had already ended gets no unwind signal, and its answer must start at once.
  2. When `shouldQueueAnswerUntilTurnEnds(sessionId)` is true: call `queueAnswerUntilTurnEnds` with the configured publish and the drive reason `session-idle`, then return.
  3. Take the turn event: the `event` argument, or a stand-in from the project window of the configured lookup: `{ sender: window.webContents, senderFrame: window.webContents.mainFrame }`, as `queuedPromptDispatcher.ts:213` builds one. A destroyed window and a missing `workspacePath` count as no window.
  4. With an event: start the turn through the configured resume function inside `setImmediate`, and write an error to the log when it rejects, as the code does today.
  5. With no event: call `queueAnswerUntilTurnEnds` with the drive reason `send-now`.
- `resumeWithLateAskUserQuestionAnswer` holds the steps of `registerAskUserQuestionAnswerHandler.ts:195-284` in the same order: return `'already-answered'` when `hasTerminalResult` is true; save the terminal result with `cancelled: false`; return `'saved'` for the provider `claude-code-cli`; build `[Resuming after answering a question]\n\n` plus one `question: answer` line for each answer; call `startLateAnswerTurn`; return `'resumed'`. Keep each log line and each comment of the moved code. Moved code keeps its existing comments and log text verbatim, including old tracker keys. The Global Constraint against tracker keys binds new text only.
- In `registerAskUserQuestionAnswerHandler.ts`, the branch becomes one call with the handler's `event`. Return `{ success: false, alreadyAnswered: true, error: "Question already answered" }` for `'already-answered'`, and `{ success: true }` for the other two results. The branch condition no longer needs `ctx.sendMessageHandler`.
- In `settleOrphanedRequestUserInput`, replace the part after the `claude-code-cli` check (lines 181 to 213) with one `startLateAnswerTurn` call that passes `buildRequestUserInputResumeMessage(answers)` and the optional `event`.
- In `registerInteractivePromptHandlers.ts:41`, pass the reason through: `(sessionId, workspacePath, reason = 'session-idle') => ctx.driveQueuedPrompts(sessionId, workspacePath, reason)`.

- [ ] **Step 4: Run the test to verify that it passes**

Run the command of step 2. Expected: PASS for the whole file. Then run `pnpm exec vitest --run packages/electron/src/main/services/ai/ipc/__tests__/registerInteractivePromptHandlers.harness.test.ts packages/electron/src/main/mcp/__tests__/codexQuestionDelivery.test.ts packages/electron/src/main/services/ai/__tests__/aiServiceIpcChannels.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit**

Files: the three source files and the test file. Message: `refactor: one shared step starts the turn of a late question answer`.

---

### Task 7: Late answers from the phone, voice and a parent session

**Files:**
- Modify: `packages/electron/src/main/services/ai/MobilePromptDelivery.ts` (after stage 3, line 198)
- Modify: `packages/electron/src/main/services/ai/AIService.ts` (`respondToInteractivePrompt`, the question branch at lines 886 to 930, and the constructor near line 255)
- Test: `packages/electron/src/main/services/ai/__tests__/questionAnswerRouting.test.ts` and `AIService.harnessAsk.test.ts` in the same folder

**Libraries:** existing code and the functions of Task 6. Hand-written: nothing.

**Interfaces:**
- Consumes: `resumeWithLateAskUserQuestionAnswer`, `settleOrphanedRequestUserInput`, `hasTerminalResult`, `configureLateAnswerWindow` (Task 6).
- Produces: no new exported name. `MobilePromptDelivery.ts` gains the internal function `settleLateMobileAnswer(descriptor: MobilePromptDeliveryDescriptor): Promise<void>`.

- [ ] **Step 1: Confirm that voice answers use the phone path**

Run: `rg -n "deliverMobilePromptResponse\(|handleAskUserQuestionResponse\(" packages/electron/src/main --glob '!**/__tests__/**'`
Expected: each caller that answers a question for the voice mode reaches `deliverMobilePromptResponse`. If a voice caller answers through another function, stop and report it to the lead.

- [ ] **Step 2: Write the failing tests**

In `questionAnswerRouting.test.ts`: import `deliverMobilePromptResponse` from `'../MobilePromptDelivery'` and `configureLateAnswerWindow` from `'../requestUserInputOrphanedAnswer'`. The logger mock of the file needs an `ai` entry with the same spies as `main`. If `MobilePromptDelivery.ts` needs a module that the file does not mock, add the narrowest mock.

```ts
describe('a late answer from the phone', () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const projectWindow = { isDestroyed: () => false, webContents: { mainFrame: {} } };
  const resume = vi.fn(async (_args: { message: string }) => undefined);
  const fromPhone = (promptType: 'ask_user_question' | 'request_user_input', ipcPayload: Record<string, unknown>) =>
    deliverMobilePromptResponse({
      promptType, sessionId: sid, waiterIds: ['toolu_q'],
      mcpChannel: (id, waiterId) => `${promptType === 'ask_user_question' ? 'ask-user-question-response' : 'request-user-input-response'}:${id}:${waiterId}`,
      ipcPayload, dbRecord: { type: `${promptType}_response`, ...ipcPayload }, notify: vi.fn(),
    });
  const question = { questionId: 'toolu_q', answers: { Q: 'A' }, cancelled: false, respondedBy: 'mobile' };

  beforeEach(() => { configureRequestUserInputResume(resume, vi.fn(async () => {}), drive); });
  afterEach(() => { configureLateAnswerWindow(null); });

  it('starts one new turn through the project window, and refuses a repeat', async () => { // spec test 8
    releaseSession();
    configureLateAnswerWindow(() => projectWindow as never);
    expect(await fromPhone('ask_user_question', question)).toBe(true);
    await settle();
    expect(resume.mock.calls).toEqual([[{
      event: { sender: projectWindow.webContents, senderFrame: projectWindow.webContents.mainFrame },
      sessionId: sid, workspacePath: '/ws', message: '[Resuming after answering a question]\n\nQ: A',
    }]]);
    expect(h.rows).toEqual([expect.objectContaining({ toolUseId: 'toolu_q' })]);
    expect(await fromPhone('ask_user_question', question)).toBe(false);
    await settle();
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it('starts the turn through the queue when the project has no open window', async () => { // Review Focus 3
    configureLateAnswerWindow(() => null);
    expect(await fromPhone('ask_user_question', question)).toBe(true);
    await settle();
    expect(resume).not.toHaveBeenCalled();
    expect([...h.queued.values()]).toEqual([expect.objectContaining({
      sessionId: sid, prompt: '[Resuming after answering a question]\n\nQ: A', documentContext: { promptOrigin: 'interactive-question' },
    })]);
    expect(drive).toHaveBeenCalledWith(sid, '/ws', 'send-now');
  });

  it('starts one new turn for a late form answer, and none for a repeat', async () => {
    configureLateAnswerWindow(() => projectWindow as never);
    const form = { promptId: 'toolu_q', answers: { ok: { type: 'confirm', value: true } }, cancelled: false, respondedBy: 'mobile' };
    await fromPhone('request_user_input', form);
    await fromPhone('request_user_input', form);
    await settle();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume.mock.calls[0][0].message).toContain('"ok"');
  });

  it('starts no turn when a live waiter takes the answer', async () => {
    configureLateAnswerWindow(() => projectWindow as never);
    h.ipcMain.on(`ask-user-question-response:${sid}:toolu_q`, vi.fn());
    expect(await fromPhone('ask_user_question', question)).toBe(true);
    await settle();
    expect(resume).not.toHaveBeenCalled();
    expect(h.rows).toEqual([]);
  });
});
```

In `AIService.harnessAsk.test.ts`: add `lateAnswer: vi.fn(async () => 'resumed')` to the hoisted names, and add this mock:

```ts
vi.mock('../requestUserInputOrphanedAnswer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../requestUserInputOrphanedAnswer')>()),
  resumeWithLateAskUserQuestionAnswer: lateAnswer,
}));
```

Then add:

```ts
describe('respondToInteractivePrompt and a question with no live waiter', () => {
  const answer = () => AIService.prototype.respondToInteractivePrompt.call({}, {
    sessionId: SESSION_ID, promptId: PROMPT_ID, promptType: 'ask_user_question_request',
    response: { answers: { Q: 'A' } }, respondedBy: 'desktop',
  });
  beforeEach(() => {
    vi.clearAllMocks();
    reservePromptAnswer.mockReturnValue(true);
    getSession.mockResolvedValue({ id: SESSION_ID, provider: 'claude-code', workspacePath: '/ws' });
    getProvider.mockReturnValue({});
  });

  it('starts the session again with the answer of a parent session', async () => { // spec test 9
    expect(await answer()).toEqual({ success: true });
    expect(lateAnswer.mock.calls).toEqual([[{
      sessionId: SESSION_ID, questionId: PROMPT_ID, answers: { Q: 'A' },
      session: expect.objectContaining({ provider: 'claude-code', workspacePath: '/ws' }),
    }]]);
  });

  it('refuses an answer to a question that has its final result', async () => {
    lateAnswer.mockResolvedValueOnce('already-answered');
    expect(await answer()).toEqual({ success: false, error: 'Question already answered' });
  });

  it('starts no late-answer turn for a session of another provider', async () => { // spec rule 1
    getSession.mockResolvedValue({ id: SESSION_ID, provider: 'openai-codex', workspacePath: '/ws' });
    await answer();
    expect(lateAnswer).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 3: Run the tests to verify that they fail**

Run: `pnpm exec vitest --run packages/electron/src/main/services/ai/__tests__/questionAnswerRouting.test.ts`, then the same command for `AIService.harnessAsk.test.ts`.
Expected: the first three phone tests FAIL, because no turn starts and no row is queued. The fourth phone test passes. The first parent test FAILS with `{ success: false, error: 'Question not found' }`. The parent test for another provider passes before the change: it pins behavior that exists today.

- [ ] **Step 4: Implement**

- `settleLateMobileAnswer` in `MobilePromptDelivery.ts`. `deliverMobilePromptResponse` awaits it after stage 3 when `providerConsumed` and `notifiedWaiter` are both `false`. Rules, in this order:
  1. Return for each prompt type but `ask_user_question` and `request_user_input`.
  2. Return when the payload has `cancelled: true`. Task 8 changes this rule.
  3. Read the session with `AISessionsRepository.get(sessionId)`. Return when no session exists.
  4. `ask_user_question`: call `resumeWithLateAskUserQuestionAnswer` with `questionId` and `answers` from the payload, and with no event.
  5. `request_user_input`: return when `hasTerminalResult(sessionId, promptId)` is true. Else call `settleOrphanedRequestUserInput` with `cancelled: false`, `respondedBy: 'mobile'` and no event.
  A throw from the late step goes to the log with `log.warn` and does not stop stage 4.
- In `respondToInteractivePrompt`, in the question branch, before the final `return`: when `resolved`, `hasAskUserQuestionWaiter` and `hasSessionFallbackWaiter` are all `false`, the response is not cancelled and the provider of the session is `claude-code`, call `resumeWithLateAskUserQuestionAnswer({ sessionId, questionId: promptId, answers: response.answers || response, session })`. Return `{ success: false, error: 'Question already answered' }` for `'already-answered'`, and `{ success: true }` for the other two results. For a session of another provider, the late-answer call does not run, and the branch keeps its behavior of today.
- In the `AIService` constructor, next to `subscribeProviderSettingsInvalidation(...)` (line 255), call `configureLateAnswerWindow((workspacePath) => findWindowByWorkspace(workspacePath))`. The arrow reads the import only at the time of use, so a test that builds `AIService` with a partial `WindowManager` mock needs no change.

- [ ] **Step 5: Run the tests to verify that they pass**

Run the two commands of step 3. Expected: PASS. Then run `pnpm exec vitest --run packages/electron/src/main/services/ai/__tests__/MobileSessionControlHandler.test.ts packages/electron/src/main/services/ai/__tests__/MobileSessionControlHandler.harness.test.ts packages/electron/src/main/services/ai/__tests__/AIService.harnessWiring.test.ts`. Expected: PASS. The last file builds a real `AIService`, so it runs the new constructor line.

- [ ] **Step 6: Commit**

Files: the two source files and the two test files. Message: `feat: a late answer from the phone, voice or a parent session starts a new turn`.

---

### Task 8: Stop and Cancel on a released session

**Files:**
- Modify: `packages/electron/src/main/services/ai/AIService.ts` (`forceSessionIdleOnCancel` at line 551, and the question branch of `respondToInteractivePrompt`)
- Modify: `packages/electron/src/main/services/ai/ipc/registerInteractivePromptHandlers.ts` (the branch at lines 205 to 232)
- Modify: `packages/electron/src/main/services/ai/requestUserInputOrphanedAnswer.ts` (`settleOrphanedRequestUserInput`, the line `if (cancelled) return;`)
- Modify: `packages/electron/src/main/services/ai/MobilePromptDelivery.ts` (`settleLateMobileAnswer`, rule 2)
- Test: `harnessStop.test.ts` and `questionAnswerRouting.test.ts` in `packages/electron/src/main/services/ai/__tests__/`

**Libraries:** existing code. Hand-written: nothing.

**Interfaces:**
- Consumes: `endReleasedWait(sessionId): Promise<boolean>` (Task 3), `releaseSession()` in `questionAnswerRouting.test.ts` (Task 6).
- Produces: no new name.

- [ ] **Step 1: Write the failing tests**

In `harnessStop.test.ts`: add `interruptSession: vi.fn()` to `mocks.stateManager`, add `endReleasedWait: vi.fn(async (id: string) => mocks.released.delete(id))` to the hoisted `mocks`, and add `endReleasedWait: mocks.endReleasedWait` to the `../waitRelease` mock of Task 5. Then:

```ts
it('14 Stop ends a released wait with one idle step', async () => { // spec test 14
  mocks.released.add('s1');
  const ai = Object.create(AIService.prototype);
  await ai.forceSessionIdleOnCancel('s1');
  expect(mocks.endReleasedWait).toHaveBeenCalledWith('s1');
  expect(mocks.stateManager.interruptSession).not.toHaveBeenCalled();
});
```

In `questionAnswerRouting.test.ts`: import `endReleasedWait` and `isWaitReleased` from `'../waitRelease'` and `settleOrphanedRequestUserInput` from `'../requestUserInputOrphanedAnswer'`.

```ts
describe('Stop and Cancel on a released session', () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('sets the session idle when the user cancels its question card', async () => { // Review Focus 2
    const { setIdle } = releaseSession();
    registerInteractivePromptHandlers({ sendMessageHandler: vi.fn(), publishQueueStateToSync: vi.fn(async () => {}), driveQueuedPrompts: drive } as any);
    expect(await h.handlers.get('claude-code:cancel-question')!({}, { questionId: 'toolu_q', sessionId: sid })).toEqual({ success: true, staleCleared: true });
    expect(setIdle).toHaveBeenCalledWith(sid);
    expect(isWaitReleased(sid)).toBe(false);
  });

  it('sets the session idle when the user cancels its form', async () => {
    const { setIdle } = releaseSession();
    await settleOrphanedRequestUserInput({ sessionId: sid, promptId: 'toolu_q', answers: {}, cancelled: true, respondedBy: 'desktop', session: { provider: 'claude-code', workspacePath: '/ws' } });
    expect(setIdle).toHaveBeenCalledWith(sid);
  });

  it('sets the session idle when the phone cancels its question', async () => {
    const { setIdle } = releaseSession();
    const cancel = { questionId: 'toolu_q', answers: {}, cancelled: true, respondedBy: 'mobile' };
    await deliverMobilePromptResponse({
      promptType: 'ask_user_question', sessionId: sid, waiterIds: ['toolu_q'],
      mcpChannel: (id, waiterId) => `ask-user-question-response:${id}:${waiterId}`,
      ipcPayload: cancel, dbRecord: { type: 'ask_user_question_response', ...cancel }, notify: vi.fn(),
    });
    expect(setIdle).toHaveBeenCalledWith(sid);
  });

  it('keeps the card answerable after a Stop', async () => { // spec test 14
    releaseSession();
    expect(await endReleasedWait(sid)).toBe(true);
    const sendMessageHandler = vi.fn();
    expect(await answerQuestion(sendMessageHandler, 'toolu_q')).toEqual({ success: true });
    await settle();
    expect(sendMessageHandler).toHaveBeenCalledTimes(1);
  });
});
```

The last test pins behavior that the earlier tasks give, and it passes before this task's change.

- [ ] **Step 2: Run the tests to verify that they fail**

Run: `pnpm exec vitest --run packages/electron/src/main/services/ai/__tests__/harnessStop.test.ts`, then the same command for `questionAnswerRouting.test.ts`.
Expected: test 14 FAILS at `endReleasedWait`. The three Cancel tests FAIL at `setIdle`.

- [ ] **Step 3: Implement**

- `forceSessionIdleOnCancel`: inside the `try`, before the `shouldForceIdleOnCancel` line, add `if (await endReleasedWait(sessionId)) return;`.
- `registerInteractivePromptHandlers.ts`: in the branch for a cancel with no live waiter, call `await endReleasedWait(resolvedSessionId)` before `return { success: true, staleCleared: true }`.
- `settleOrphanedRequestUserInput`: `if (cancelled) { await endReleasedWait(sessionId); return; }`.
- `settleLateMobileAnswer`, rule 2: `await endReleasedWait(sessionId)` and then return.
- `respondToInteractivePrompt`, question branch: when no waiter took the response and the response is cancelled, call `await endReleasedWait(sessionId)`.

Each call does nothing for a session with no mark, so a Cancel on a card of a session that runs another turn changes nothing.

- [ ] **Step 4: Run the tests to verify that they pass**

Run the two commands of step 2. Expected: PASS. Then run `pnpm exec vitest --run packages/electron/src/main/services/ai/__tests__/sessionSettlePolicy.test.ts packages/electron/src/main/services/ai/__tests__/AIService.harnessAsk.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit**

Files: the four source files and the two test files. Message: `feat: Stop and Cancel set a released session to idle`.

---

### Task 9: The setting, its control and the wiring

**Files:**
- Modify: `packages/electron/src/shared/settings/keys.ts` (after `'ai.busySendBehavior'`, line 299)
- Modify: `packages/electron/src/renderer/components/Settings/AgentFeaturesPanel.tsx` (after the row with the class `agent-busy-send-behavior`, line 363)
- Create: `packages/electron/src/main/services/ai/waitReleaseWiring.ts`
- Modify: `packages/electron/src/main/services/ai/AIService.ts` (the constructor, near line 255)
- Test: `packages/electron/src/main/services/__tests__/SettingsService.test.ts`, `packages/electron/src/renderer/components/GlobalSettings/panels/__tests__/ExternalSessionFollowSetting.test.tsx`, `packages/electron/src/main/services/ai/__tests__/waitRelease.test.ts`, `packages/runtime/src/ai/server/__tests__/SessionStateManager.test.ts`

**Libraries:** Zod through the settings registry (`setting(...)`), `settingAtom` with Jotai `useAtom`, a native `<select>` as the two controls above it use. Hand-written: nothing.

**Interfaces:**
- Consumes: `configureWaitRelease(deps)` and `WaitReleaseDeps` (Task 3), `getWaitReleaseFacts()` and `releaseWaitingTurn()` (Task 2).
- Produces: the settings key `'ai.waitReleaseMinutes'` with the values `0 | 5 | 15 | 60`, and `export function wireWaitRelease(): void` in `waitReleaseWiring.ts`.

- [ ] **Step 1: Write the failing tests**

In `SettingsService.test.ts`:

```ts
it('holds the wait release time: 5 by default, and the four values only', async () => {
  const { getSettingsService } = await import('../SettingsService');
  const svc = getSettingsService();
  expect(svc.get('ai.waitReleaseMinutes')).toBe(5);
  for (const minutes of [0, 15, 60, 5] as const) {
    svc.set('ai.waitReleaseMinutes', minutes);
    expect(svc.get('ai.waitReleaseMinutes')).toBe(minutes);
  }
  expect(() => svc.set('ai.waitReleaseMinutes', 7 as any)).toThrow(/schema validation failed/);
});
```

In `ExternalSessionFollowSetting.test.tsx`, add a new `it('persists the wait release minutes in Agent Features', ...)` in that file. Do not append to the existing test. Reuse the setup and the cleanup (the `try` and `} finally {` layout) of the existing test in that file. The new `it` holds these assertions:

```ts
// Wait release: the control writes the minutes as a number, and 0 means Never.
const waitRelease = screen.getByTestId<HTMLSelectElement>('wait-release-minutes-select');
expect(waitRelease.value).toBe('5');
expect([...waitRelease.options].map((option) => [option.value, option.textContent])).toEqual([['5', '5 minutes'], ['15', '15 minutes'], ['60', '60 minutes'], ['0', 'Never']]);
fireEvent.change(waitRelease, { target: { value: '0' } });
expect(settingsSet).toHaveBeenLastCalledWith('ai.waitReleaseMinutes', 0);
act(() => changed({ key: 'ai.waitReleaseMinutes', value: 0 }));
expect(waitRelease.value).toBe('0');
act(() => changed({ key: 'ai.waitReleaseMinutes', value: 5 }));
```

In `waitRelease.test.ts`, add the mocks at the top of the file, import `wireWaitRelease` from `'../waitReleaseWiring'`, and add one `describe` at the end. The mocks reach only `waitReleaseWiring.ts`, because `waitRelease.ts` imports none of these modules.

```ts
const app = vi.hoisted(() => ({
  minutes: 5 as number,
  getProvider: vi.fn(),
  updateActivity: vi.fn(async () => {}),
  interruptSession: vi.fn(async () => {}),
  info: vi.fn(),
}));
vi.mock('../../SettingsService', () => ({ getSettingsService: () => ({ get: (key: string) => (key === 'ai.waitReleaseMinutes' ? app.minutes : undefined) }) }));
vi.mock('@nimbalyst/runtime/ai/server', () => ({ ProviderFactory: { getProvider: app.getProvider } }));
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({ getSessionStateManager: () => ({ updateActivity: app.updateActivity, interruptSession: app.interruptSession }) }));
vi.mock('../../../utils/logger', () => ({ logger: { main: { info: app.info, warn: vi.fn(), error: vi.fn() } } }));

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
```

In `SessionStateManager.test.ts`, add one test. It pins behavior that exists today, and it passes before the change. The wiring depends on that behavior: the release changes only the stream flag, so the session keeps its status, stays tracked, and sends no turn-end event (spec tests 10 and 13).

```ts
it('keeps a waiting session tracked, and sends no turn-end event, when only the stream flag goes off', async () => {
  const listener = vi.fn<(event: SessionStateEvent) => void>();
  manager.subscribe(listener);
  await manager.startSession({ sessionId: 'session-waits', workspacePath: '/workspace/project' });
  await manager.updateActivity({ sessionId: 'session-waits', status: 'waiting_for_input' });
  listener.mockClear();

  await manager.updateActivity({ sessionId: 'session-waits', isStreaming: false });

  expect(manager.getSessionState('session-waits')).toEqual(expect.objectContaining({ status: 'waiting_for_input', isStreaming: false }));
  // The 5-minute reconcile of the saved "waits" flag leaves each tracked session alone.
  expect(manager.getTrackedSessionIds()).toContain('session-waits');
  expect(listener.mock.calls.map(([event]) => event.type)).toEqual(['session:activity']);
});
```

- [ ] **Step 2: Run the tests to verify that they fail**

Run: `pnpm exec vitest --run packages/electron/src/main/services/__tests__/SettingsService.test.ts`, then the same command for `ExternalSessionFollowSetting.test.tsx` and for `waitRelease.test.ts`.
Expected: FAIL in each file: the key is unknown, the test id is missing, and the module `../waitReleaseWiring` does not exist.
Then run `pnpm exec vitest --run packages/runtime/src/ai/server/__tests__/SessionStateManager.test.ts`. Expected: PASS, because that test pins behavior that exists today.

- [ ] **Step 3: Implement**

- `keys.ts`, after `'ai.busySendBehavior'`:

```ts
'ai.waitReleaseMinutes': setting(
  z.union([z.literal(0), z.literal(5), z.literal(15), z.literal(60)]),
  { store: 'ai-settings', path: 'waitReleaseMinutes' },
  5,
),
```

- `AgentFeaturesPanel.tsx`: read the value with `const [waitReleaseMinutes, setWaitReleaseMinutes] = useAtom(settingAtom('ai.waitReleaseMinutes'));`. Add a row below the `agent-busy-send-behavior` row with the same markup and classes. Root class: `agent-wait-release`. Title: `Free memory while a session waits for your answer`. Help text: `Claude Agent sessions only. After this time with no answer, Nimbalyst closes the process of the session. The question stays open, and your answer continues the same conversation.` The `<select>` has `data-testid="wait-release-minutes-select"`, the options `5` "5 minutes", `15` "15 minutes", `60` "60 minutes" and `0` "Never" in this order, and writes `Number(event.target.value)`.
- `waitReleaseWiring.ts`: `wireWaitRelease()` calls `configureWaitRelease` with these deps. The provider of a session is `ProviderFactory.getProvider('claude-code', sessionId)`, cast to its two wait-release methods as `drainFollowUp.ts:11` casts a provider.
  - `minutes`: `getSettingsService().get('ai.waitReleaseMinutes')`.
  - `facts`: `getWaitReleaseFacts()` of the provider, or `null` with no provider.
  - `closeProcess`: `releaseWaitingTurn()` of the provider. Throw an `Error` with no provider.
  - `setNotStreaming`: `getSessionStateManager().updateActivity({ sessionId, isStreaming: false })`.
  - `setIdle`: `getSessionStateManager().interruptSession(sessionId)`.
  - `log`: `logger.main.info`.
- `AIService` constructor, next to the `configureLateAnswerWindow` call of Task 7: `wireWaitRelease();`.

- [ ] **Step 4: Run the tests to verify that they pass**

Run the four commands of step 2. Expected: PASS for each file. Then run `pnpm exec vitest --run packages/electron/src/shared/settings/__tests__/rendererWritableSettings.test.ts packages/electron/src/main/services/ai/__tests__/aiServiceIpcChannels.test.ts packages/electron/src/main/services/ai/__tests__/AIService.harnessWiring.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit**

Files: the four source files and the four test files. Message: `feat: setting for the time before a waiting session frees its memory`.

---

### Task 10: Records, the gate and the live check

**Files:**
- Modify: `docs/FEATURE_INVENTORY.md` (below the "Sending while the agent works" bullet under `## Agent Mode`, line 184)
- Modify: `CHANGELOG.md`, as a part of the commit step only

**Libraries:** none.

**Interfaces:**
- Consumes: the finished Tasks 1 to 9.
- Produces: the product records, and the evidence that the feature works.

- [ ] **Step 1: Run the gate one time**

Run: `pnpm typecheck && pnpm test:prepush`
Expected: exit code 0. On a failure, read `pnpm run test:last`. Do not run the suite a second time to see the failure. If a test fails on `localStorage` under Node 26, run the gate with `NODE_OPTIONS=--no-experimental-webstorage`.

- [ ] **Step 2: Add the feature inventory entry**

Add this bullet below the "Sending while the agent works" bullet:

`- Free memory while a session waits (Settings > Agent Features): a Claude Agent session that waits on a question closes its process after 5 minutes (default), 15 minutes or 60 minutes, or never. The question stays open and the session stays in the waiting lists. A late answer from the desktop, the phone, voice or a parent session continues the same conversation.`

- [ ] **Step 3: Commit the records**

Follow `.claude/commands/commit.md`: add one line under `### Changed` in `CHANGELOG.md` as a part of this commit: `- Claude Agent sessions that wait for your answer now free their memory after 5 minutes. The question stays open, and your answer continues the same conversation. Change the time in Settings > Agent Features.` Files: `docs/FEATURE_INVENTORY.md` and `CHANGELOG.md`. Message: `docs: record the wait release feature`.

- [ ] **Step 4: Live check in a development build**

The lead asks the owner to start the development build. Do not run `pnpm run dev` and do not restart the app without the owner's yes. Run the 7 steps of "Live check in a development build" in the spec, with the setting at 5 minutes. Observe with `ps`, `get_main_process_logs` and the transcript. Record each step as passed or failed, with the log line `[WaitRelease] Released session ...` and the memory numbers before and after.

Then run one check that the spec does not list. It covers rule 10. Type a new message in a released session and give no answer. Expected: the question card closes, one new turn starts, and the session leaves the waiting lists.

- [ ] **Step 5: Report**

Report the gate result, the live check result and each step that did not pass. Say "unverified" for each live check step that did not run.

#### Task 10 result

- Date: 2026-12-21, branch head `03ac984bb`.
- Gate: passed. `pnpm typecheck` passed in 40 workspaces. `pnpm test:prepush` passed 2434 test files and 23494 tests, with 8 files and 44 tests skipped. The run used `NODE_OPTIONS=--no-experimental-webstorage`.
- Records: committed in `ab1b61a98`.
- Live check: unverified. A `dev:user2` build started, but no Claude session ran in it. Each of the 7 live steps and the rule 10 check is unverified.
- Decision: the owner chose to merge into local `main` without the live check. The live check stays open as a known gap.

---

## Spec coverage

| Spec rule | Where |
|:--|:--|
| 1, scope | Task 4 (no timer for a `claude-code-cli` session), Task 9 (the wiring reads the `claude-code` provider only) |
| 2, start | Tasks 3 and 4 |
| 3, fast answer | Tasks 3 and 4 |
| 4, check | Task 2 (the facts), Task 3 (`waitReleaseBlocker`) |
| 5, check again | Task 3 |
| 6, release | Task 1 (spike), Task 2 (`releaseWaitingTurn`), Tasks 3 and 4 |
| 7, not a turn end | Task 5, and the state test in Task 9 |
| 8, markers | Task 4, Task 5 (no sync publish), and the state test in Task 9 |
| 9, late answer | Tasks 6 and 7 |
| 10, new message | No code change. Task 4 leaves no waiter, as a Stop does, so `supersedeOpenQuestions` closes the question at the start of a human turn. Task 5 clears the mark at that turn start. Task 10 checks the case live. |
| 11, Stop | Task 8 |
| 12, app restart | No code change. The mark lives in memory, so a restart acts as today. |
| 13, log | Tasks 3 and 9 |

| Spec test | Test in this plan |
|--:|:--|
| 1 | Task 3, "releases at the end of the timer and writes one log line" |
| 2 | Task 3, "checks again after a full wait when other work lives in the process" |
| 3 | Task 3, "stops the timer when the question settles first", and Task 4, "continues the same turn when the answer comes before the end of the timer" |
| 4 | Task 3, "starts no timer when the setting is Never" |
| 5 and 6 | Task 6, "starts one new turn with the question and the answer, and refuses a second click" |
| 7 | Task 6, "holds an answer that arrives while the release unwinds, then starts exactly one turn" |
| 8 | Task 7, "starts one new turn through the project window, and refuses a repeat" |
| 9 | Task 7, "starts the session again with the answer of a parent session" |
| 10 | Task 5 (no `endSession`, no error status), Tasks 3 and 9 (no idle step), and the state test in Task 9 |
| 11 | Task 5 (no `endSession`, and the queue hook), with the dispatcher test that exists at `queuedPromptDispatcher.test.ts:715` |
| 12 | Task 5, the three "runs no turn-end effect" tests and test 13 in `harnessStop.test.ts` |
| 13 | Task 4 (the markers), and the state test in Task 9: the session stays tracked, so the 5-minute reconcile leaves the flag (`pendingPromptTerminalClear.test.ts:46` tests that rule) |
| 14 | Task 8, test 14 in `harnessStop.test.ts` and "keeps the card answerable after a Stop" |

## Known risks

1. Claude Code can move a long tool call to the background. The spike (Task 1, "Spike result" block) observed that Claude Code left the call in flight past 120 seconds. The move to the background was not observed. If it happens, the provider still counts the call as outstanding (`ClaudeCodeProvider.ts:1703`), so rule 8 of the check in Task 3 passes, and rule 7 allows the task only when it carries the tool-use id of the question. If Claude Code acts in another way, the check blocks each release. That result is safe, and the feature then frees no memory.
2. The spike in Task 1 runs against the SDK, not against the provider class. The live check in Task 10 is the first run of the full path. Its wait of 5 minutes is longer than 120 seconds, so the live check also covers a release after the model's turn ended.
3. A user who sends a message in the short time while a released turn unwinds starts a turn that overlaps the old one. The plan adds no guard for that case: the provider already handles a new turn over an old turn.
4. A phone answer for a project with no open window goes through the message queue. A paused queue holds that answer until the queue runs again.
5. `ClaudeCodeProvider.abort()` (line 2304) does more than close the process. It cancels MCP app actions, rejects provider-held questions (`rejectAllPendingQuestions`), kills teammates, reports lost background shells as a session error (`reportLostShells`), and marks running tasks as stopped (`reapRunningTasks`). The check in Task 3 blocks each of these cases first: a provider-held question (`pendingUserInteraction`), teammate work, a running task other than the question, and a tool call in flight. If a later change adds a new side effect to `abort()`, check it against these rules.

## Code graph check

Checked on 2026-12-21 with codebase-memory-mcp, after a new index of this checkout. The plan names each caller of `endSession` and `interruptSession` that a released session can reach: the stream listeners, the `complete` branch, the error paths, the queue chain end (through the `isLeadTurnPending` hook) and Cancel on both question types. The other callers cannot reach a released session: `teammateIdleWake` (teammate work blocks a release), the commit proposal with no waiter (a live commit proposal blocks a release), `clearStuckRunningState` (it acts only on a session that runs or streams), and the app shutdown. `recoverStaleSessions` keeps each `waiting_for_input` session at startup.
