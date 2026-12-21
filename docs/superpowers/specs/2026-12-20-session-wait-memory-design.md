Design read: nimbalyst-forked at bff462f10.

# Free the memory of a session that waits for an answer — Design

**Status:** Approved. The owner approved this design on 2026-12-20. The approach is the author's pick, and the owner accepted it.
**Build plan:** `docs/superpowers/specs/2026-12-20-session-wait-memory-plan.md`. The plan lists the calls that it adds to this design.
**Author:** Claude (Mythos 5.2), from a brainstorm with the owner
**Date:** 2026-12-20
**Size:** a project. The first draft said "a small project". A builder check found three more parts (see "What the builder check changed").

All paths are relative to the repository root. The author checked each code reference against the commit in the first line.

---

## Intent

A Claude Code session that asks the user a question keeps its `claude` process until the user answers. The process holds memory for all of that time. The owner wants Nimbalyst to give that memory back while the session waits. The session must keep its context.

## What happens today

The author measured these numbers on 2026-12-20 on the owner's Mac. The packaged app was open for 4 h 11 min. Memory is the macOS physical footprint, the same number that Activity Monitor shows.

| Group | Processes | Memory (MB) |
|:--|--:|--:|
| Nimbalyst windows | 3 | 1323 |
| Nimbalyst main process | 1 | 1276 |
| `claude` session processes | 5 | 1266 |
| Extension helper processes | 48 | 995 |
| Helpers that the `claude` processes started | 53 | 951 |
| Other | 7 | 192 |
| Total | 117 | 6003 |

The count in the Other row is the total minus the other rows. The 5 `claude` processes held 209 to 356 MB each.

How a session uses a process:

- Nimbalyst starts one `claude` process for each session turn. The process exits when the turn ends (`endTurn`, `packages/runtime/src/ai/server/providers/ClaudeCodeProvider.ts:2197`). Three sessions that had finished their turn held no process.
- A question does not end the turn. The question tool blocks until the user answers (`packages/electron/src/main/mcp/tools/askUserQuestionHandler.ts:233`). No timer ends the wait. A heartbeat keeps the call alive (`packages/electron/src/main/mcp/tools/interactivePromptKeepalive.ts:20`).
- Example: one session asked a question at 18:40 UTC. Its process was 3 h 48 min old at 0% CPU at the time of the measurement. The process held 244 MB. Its 4 MCP helper processes held 107 MB. The total is 351 MB.
- 7 sessions had the status `waiting_for_input`. One of the 7 held a live process. The other 6 held no process. The likely cause is an app restart during the wait, because a restart keeps this status (`packages/runtime/src/ai/server/SessionStateManager.ts:439`).
- The Claude Agent SDK runs one subprocess for each session. Nimbalyst cannot run the agent inside its own process. Source: "Hosting the Agent SDK", https://code.claude.com/docs/en/agent-sdk/hosting ("One agent session maps to one subprocess.").

How the lists know that a session waits:

- The board, the session list and the tray read a saved flag, `hasPendingPrompt` (`packages/electron/src/main/services/ai/pendingPromptPersistence.ts:4`). In the windows, only the voice mode and the meta agent view read the status `waiting_for_input`.
- Four clean-ups clear the flag today:
  - The end of the question call (`packages/electron/src/main/mcp/tools/askUserQuestionHandler.ts:319`).
  - A turn end event: completed, error or interrupted (`packages/electron/src/main/services/ai/pendingPromptTerminalClear.ts:21`).
  - A sweep that runs each 5 minutes. The sweep clears the flag of a session with no live call and no tracked turn (`packages/electron/src/main/ipc/SessionStateHandlers.ts:143`).
  - The app start (`packages/electron/src/main/ipc/SessionStateHandlers.ts:112`).
- So after a Stop or an app restart, the card stays answerable, but the session leaves the lists of sessions that wait.

How fast the owner answers. The sample is 77 answered questions in the message rows with an id above 2250000. Those rows start at about 2026-12-16. The shares are rounded.

| Time to answer | Answers | Share |
|:--|--:|--:|
| Under 1 minute | 31 | 40% |
| 1 to 5 minutes | 15 | 19% |
| 5 to 30 minutes | 8 | 10% |
| 30 to 60 minutes | 8 | 10% |
| Over 1 hour | 15 | 19% |

46 answers (60%) came within 5 minutes. 31 answers (40%) came later.

Which tools wait on the user, in the same rows:

| Tool | Calls |
|:--|--:|
| Nimbalyst `AskUserQuestion` | 81 |
| Nimbalyst commit proposal | 13 |
| Built-in `AskUserQuestion` | 3 |
| Nimbalyst `PromptForUserInput` | 2 |
| Plan approval (`ExitPlanMode`) | 0 |

## Goals

1. A session that waits for an answer gives back the memory of its `claude` process and of the helpers that the process started.
2. The session keeps its full context. A late answer continues the same conversation.
3. A fast answer works as today, in the same turn and the same process.
4. The question card looks and works the same before and after the process closes.
5. While the app runs, the session stays in the lists of sessions that wait for the user: the board, the tray and mobile.
6. An answer continues the session from each place that can answer: the desktop card, the phone and a parent session.

## Non-goals

- A Nimbalyst name for the `claude` processes in Activity Monitor.
- A process panel inside Nimbalyst.
- The 48 extension helper processes (995 MB). One process runs for each extension in each open project (`packages/electron/src/main/extensions/PrivilegedExtensionHost.ts:1099`). That work is a separate project.
- A change to an app restart. A restart clears the "waits" flag of each session today, and each card stays answerable. A released session gets the same result.
- The commit proposal. A late response with no live call saves the response and sets the session to idle. No new turn starts (`packages/electron/src/main/ipc/sessionPromptResponseHandler.ts:362`).
- Plan approval. A late response with no live call only writes a warning (`packages/runtime/src/ai/server/providers/ClaudeCodeProvider.ts:3813`). The sample has 0 calls.
- Tool permission. The card closes when its call ends (`packages/electron/src/main/mcp/tools/interactivePromptAbandonment.ts:56`).
- The built-in `AskUserQuestion` tool (3 of 84 question calls). A turn abort rejects each open built-in question, and a code comment says that the rejection logs a cancelled result (`packages/runtime/src/ai/server/providers/ClaudeCodeProvider.ts:3891` and `:3881`).
- Other providers, and the `claude-code-cli` terminal sessions.

## Anti-goals

Each of these results makes the feature a failure, even if memory use goes down.

- An answer is lost, or one answer starts two turns.
- The model runs a step when the wait ends: a guess, a "timed out" reply, or any other token use.
- The release stops work that cannot start again: a background command, a sub-agent or a teammate.
- The card shows "Cancelled", or its buttons stop working.
- The session loses context.
- The session drops out of the lists of sessions that wait, while the app runs.
- A parent session gets a "finished" or a "failed" report for a child session that only waits.
- A queued message or a wakeup starts because of the release.
- The user gets a new confirmation step.

## Constraints

- Only the end of the process returns its memory. Nimbalyst cannot shrink a live `claude` process from outside.
- Background work lives in the process and stops with the process (`reapWorkThatDiedWithCli`, `packages/runtime/src/ai/server/providers/ClaudeCodeProvider.ts:2286`).
- A call that ends with no answer returns a cancelled result to Claude Code (`packages/electron/src/main/mcp/tools/askUserQuestionHandler.ts:349`). If the turn is still alive at that moment, the model reads the result and runs a step. The release must prevent that step.
- Many parts of Nimbalyst act on a turn end. 18 files in `packages/electron/src/main` and `packages/electron/src/renderer/store` name the event `session:completed`. Known examples: the report to a parent session (`packages/electron/src/main/services/MetaAgentService.ts:1404`), the start of queued messages when a session goes idle (`driveQueuedPrompts`, `packages/electron/src/main/services/ai/ipc/registerInteractivePromptHandlers.ts:34`), and the clean-up of the "waits" flag.
- Claude Code has an idle watchdog for a long MCP call. The watchdog ends a call after 300 seconds with no progress. The heartbeat resets the watchdog (`packages/electron/src/main/mcp/tools/interactivePromptKeepalive.ts:4`), and Nimbalyst also sets the watchdog limit to 0 (`packages/runtime/src/ai/server/providers/claudeCode/sdkOptionsBuilder.ts:601`).
- A code comment says that Claude Code can move an MCP call to the background after 120 seconds. The model then gets a short notice, and the turn continues (`packages/runtime/src/ai/server/interactivePromptTools.ts:138`). The measured session did not do this: its turn blocked for 3 h 48 min. The author does not know when Claude Code moves a question call. The design must work in both cases.
- The transcript must stay valid for a resume.
- Project rules: a failing test comes first for main-process and IPC behavior. No new dependency without the owner's yes. No restriction that nobody asked for, so the setting has an off value.

## Approaches

- **A. Close after a wait (picked).** Nimbalyst waits for the answer for a set time, then closes the process. The card stays open. A late answer starts a new process with the full history. Trade-off: a late answer starts as a new message starts, not at once.
- **B. Close at once.** Each question ends the turn at once. This approach saves the most memory. Trade-off: each answer starts slower, also the 60% that come within 5 minutes. The behavior changes for every user and every question.
- **C. Close when memory is low.** Nimbalyst closes the oldest waits when the Mac runs low on memory. Trade-off: the rules are guesses and are hard to test. The processes stay in the process list on most days.

The author picked A for two reasons. A fits the measured answer times: 60% of the answers stay instant, and the other 40% return memory. Nimbalyst also has a part of A already: a late answer on the desktop card starts the session again (see "What exists already").

## Design

This document calls the feature "wait release". The code already uses the word "park" for a different thing: Claude Code parks a slow call and moves the call to the background (`packages/runtime/src/ai/server/interactivePromptTools.ts:138`).

```mermaid
flowchart LR
    Q[Question asked] --> W[Wait with process]
    W -->|Answer in time| S[Same turn continues]
    W -->|Time is up| C{Other work in process?}
    C -->|Yes| W
    C -->|No| R[Process closes, card stays open]
    R -->|Late answer| N[New process with full history]
```

### The main rule

The release is invisible. After a release, each part of Nimbalyst that asks "does this session wait for the user?" gets the same answer as before the release. Only the process is gone.

One thing is different after a release: an answer starts a new turn, because no turn is left to continue.

### Rules

1. **Scope.** The feature covers Claude Code SDK sessions (the `provider` is `claude-code`). The feature covers two question tools: Nimbalyst `AskUserQuestion` and Nimbalyst `PromptForUserInput`.
2. **Start.** When a question starts to wait, Nimbalyst starts a timer for that question. The setting gives the time. The default is 5 minutes.
3. **Fast answer.** An answer before the end of the timer works as today. The timer stops.
4. **Check.** At the end of the timer, Nimbalyst releases the wait only if all of these are true:
   - The setting is on.
   - The session is in scope.
   - The turn waits on nothing but question prompts.
   - No background command, sub-agent or teammate lives in the process (`hasWorkRunningInCli`, `packages/runtime/src/ai/server/providers/ClaudeCodeProvider.ts:2281`, and the teammate state).
   - A question call that Claude Code moved to the background is still a wait on a question. That call is not other work.
5. **Check again.** If a check fails, Nimbalyst starts the timer again and checks at its end.
6. **Release.** Nimbalyst closes the process with no model step. The call of each open question in that turn comes down, and each card stays answerable, as `shouldTerminalizePrompt` already does for a call that the client left (`packages/electron/src/main/mcp/tools/interactivePromptAbandonment.ts:56`).
7. **A release is not a turn end.** Nimbalyst sends no `session:completed`, no `session:error` and no `session:interrupted` event for a release. A parent session gets no report. No queued message and no wakeup starts.
8. **The "waits" markers stay.** A released session keeps all three markers, and the 5-minute sweep leaves a released session alone:
   - The session status `waiting_for_input`. The turn end and the stop path set `idle` today (`packages/runtime/src/ai/server/SessionStateManager.ts:240` and `:285`).
   - The saved flag `hasPendingPrompt` (`packages/electron/src/main/mcp/tools/askUserQuestionHandler.ts:319`).
   - The "waiting for your response" flag of the open windows (`packages/electron/src/main/mcp/tools/askUserQuestionHandler.ts:322`).
9. **Late answer.** An answer starts a new turn from each answer path. Nimbalyst saves the answer as the result of the question. The new turn gets the message `[Resuming after answering a question]`, the question and the answer. The SDK resumes the conversation from the stored `providerSessionId`. The table below shows the state of each path today.
10. **New message, no answer.** The existing behavior applies: a new message from the user closes each open question for good (`packages/electron/src/main/services/ai/supersedeOpenQuestions.ts:1`).
11. **Stop.** A Stop on a released session sets the session to idle, as a Stop does today. The card stays answerable.
12. **App restart.** A restart acts as today for each session that waits, released or not: the status stays, the flag goes, and the card stays answerable.
13. **Log.** Nimbalyst writes one main-log line for each release, with the session id and the minutes that the session waited.

The answer paths:

| Answer path | A late answer today | Work |
|:--|:--|:--|
| Desktop card, `AskUserQuestion` | Starts a new turn (`packages/electron/src/main/services/ai/ipc/registerAskUserQuestionAnswerHandler.ts:185`) | Reuse |
| Desktop card, `PromptForUserInput` | Starts a new turn (`packages/electron/src/main/ipc/sessionPromptResponseHandler.ts:328`) | Reuse |
| Phone | Saves the answer. No new turn starts (`packages/electron/src/main/services/ai/MobilePromptDelivery.ts:109`) | Add the new turn |
| Parent session | Saves the answer. No new turn starts (`packages/electron/src/main/services/ai/AIService.ts:801`, from `packages/electron/src/main/services/MetaAgentService.ts:1340`) | Add the new turn |
| Voice | Not checked | The builder checks |

The author read the phone path and the parent path in the code. The author did not test them in the app. The same gap exists today after a Stop or an app restart.

### Setting

- User text: "Free memory while a session waits for your answer".
- Values: 5 minutes (default), 15 minutes, 60 minutes, Never.
- Place: Settings, in the Agent Features panel, below "Sending while the agent is working". The settings registry holds the value (`packages/electron/src/shared/settings/keys.ts`). The main process reads the value through the settings service at the time of use.

### What the user sees

- The card does not change.
- The session stays in the lists of sessions that wait, while the app runs.
- A late answer starts as a normal new message starts: a new process loads the history. Each new turn starts a new process today, and an answer after an app restart already works this way.
- A lead session gets no report when one of its child sessions is released.
- Activity Monitor shows fewer `claude` processes.

### Expected result

Each released session returns about 350 MB. The basis is one measured session: 244 MB for the process and 107 MB for its helpers.

## What exists already

| Part | Where | Use |
|:--|:--|:--|
| A late answer on the desktop card starts the session again | See the answer paths table | Reuse. The model for the other paths |
| The rule that keeps a card answerable after its call ends | `packages/electron/src/main/mcp/tools/interactivePromptAbandonment.ts:56` | Reuse. Add a settle reason if the builder needs one |
| Stop keeps an open question answerable on purpose | `packages/electron/src/main/services/ai/supersedeOpenQuestions.ts:4` | The model for the release |
| The wait of each question tool | `packages/electron/src/main/mcp/tools/askUserQuestionHandler.ts:233` and `packages/electron/src/main/mcp/tools/interactiveToolHandlers.ts:1511` | Put the timer here or next to these waits |
| The answer to "does other work run in the process" | `packages/runtime/src/ai/server/providers/ClaudeCodeProvider.ts:2281` | Reuse for the check |
| The step that closes the process | `packages/runtime/src/ai/server/providers/ClaudeCodeProvider.ts:2197` | Reuse the process part. The release must not send the turn-end events |
| A waiting status with no process | `packages/runtime/src/ai/server/SessionStateManager.ts:439` | Reuse |

## What is new

- The timer and the check.
- The release: a way to close the process that is not a turn end.
- A "released" state. The sweep, Stop, the turn start and the queue read this state.
- The new turn for a late answer from the phone and from a parent session.
- The setting.
- The log line.

## Libraries

The design adds no dependency.

| Part | Library |
|:--|:--|
| Timer | Node `setTimeout` (standard library), with vitest fake timers in the tests |
| End of the process | `@anthropic-ai/claude-agent-sdk` 0.3.336: `Query.interrupt()`, or one of the options in "Left to the builder" |
| Setting | The existing settings registry and settings service, with one Zod schema for each key |
| Late answer | Existing Nimbalyst code (see "What exists already") |

## Decisions and calls

The owner decided:

- The first result of the session memory work is to free the memory of sessions that wait (2026-12-20).
- The session must keep its context (the owner's question on 2026-12-20).
- This design, with the default wait of 5 minutes. The owner had a 15-minute option and kept 5 minutes (2026-12-20).

The author made these calls. The owner accepted them with the approval, and the owner can change each one.

- Approach A.
- The setting has 4 values, and one of them turns the feature off.
- The scope is the two Nimbalyst question tools in Claude Code SDK sessions.
- No release while other work lives in the process.
- The release is invisible: the markers stay, and no turn-end event goes out.
- Each answer path starts a new turn. This call follows from the anti-goal "an answer is lost".
- An app restart acts as today.
- The word "release", not "park".

## What the builder check changed

A fresh agent read the first draft as a builder and asked three questions. The author checked each one in the code.

1. **Do phone and parent-session answers start a released session again?** Today they save the answer and start no turn. The draft said that the existing paths handle a late answer. Now rule 9 and goal 6 cover each answer path.
2. **Does a released session stay in the lists after an app restart?** The lists read the saved flag, and the app start clears the flag today. The draft said that a restart keeps the session in the waiting state. Now rule 8 covers the time while the app runs, and rule 12 leaves the restart as today.
3. **Does a release tell a parent session that its child finished?** A turn end can send that report. Now rule 7 says that a release sends no turn-end event.

## Corrections after the approval

The plan research on 2026-12-20 found two errors in the "Setting" section. The author corrected both. Neither one changes a rule.

1. **The store.** The first text named the app-settings store (`packages/electron/src/main/utils/store.ts`). A new setting belongs in the settings registry (`packages/electron/src/shared/settings/keys.ts`). The settings service reads and writes each registry key.
2. **The panel.** The first text named the Claude Code panel. That panel has no pick-one control, and the panel also shows in the Project tab, where a global setting looks like a project setting. The Agent Features panel already holds two pick-one controls and other settings that apply to Claude sessions only. This is the author's call, and the owner can change it.

## Left to the builder

- **How to close the process with no model step.** There are three options. The first plan task is a failing test and a short spike that picks one option. The picked option must pass every anti-goal.
  1. The path that the Stop button uses: `Query.interrupt()` and the process end. The code says that Stop leaves an open question answerable on purpose (`packages/electron/src/main/services/ai/supersedeOpenQuestions.ts:4`).
  2. A hook result with `continue: false` (`SyncHookJSONOutput`, `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts:10894`).
  3. An MCP result with `_meta['claude/endTurn']`. The SDK types name this key (`node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts:2328`). The types do not describe its form.
- Where the "released" state lives, and which parts read it. The builder reads each of the 18 files that name `session:completed` and decides what a release means there.
- One shared step for the new turn of a late answer, or one step in each answer path. The author prefers one shared step, built from the desktop code.
- Where the timer lives, and how the timer reaches the provider of the session.
- What Claude Code does with a question call after 120 seconds, and how the check of rule 4 reads that case.
- How voice answers reach a session.
- The words and the layout of the setting.
- The `docs/FEATURE_INVENTORY.md` entry, and the CHANGELOG line at commit time.

## How to verify

Unit tests. Each test fails first.

1. No answer and no other work: the release happens at the end of the timer.
2. Other work in the process: no release, and the check runs again.
3. An answer before the end of the timer: the same turn continues, with no release.
4. The setting "Never": no timer starts.
5. A release, then an answer on the desktop card: one new turn starts, with the question and the answer.
6. A release, then a second click on the same answer: Nimbalyst refuses the second click as already answered.
7. An answer that arrives while the release runs: exactly one turn gets the answer.
8. A release, then an answer from the phone: one new turn starts.
9. A release, then an answer from a parent session: one new turn starts.
10. A release sends no `session:completed`, no `session:error` and no `session:interrupted` event.
11. A release of a child session: the parent session gets no report.
12. A release with a queued message: the queued message does not start.
13. After a release, the three markers of rule 8 still say that the session waits. The 5-minute sweep leaves the flag.
14. A Stop on a released session: the session goes to idle, and the card stays answerable.

Live check in a development build:

1. A session asks a question. `ps` shows its `claude` process.
2. After the wait time, the process is gone and the log line is in the main log. The card is still open, and the board still shows the session as a session that waits.
3. The answer starts a new process with `--resume`. The model continues with the answer, and the model recalls a detail from early in the session.
4. The model ran no step between the release and the answer. The transcript shows no new model message in that time.
5. The same check with an answer from the phone.
6. The same check with a child session: the lead session gets no report at the release.
7. Compare the memory before and after. The expected return is about 350 MB for each released session.

## Open points for the owner

- Must a session with an open question stay in the lists after an app restart? Today the session leaves the lists. A change there is a separate piece of work.
- After the feature works in the fork: offer the change to upstream Nimbalyst?
