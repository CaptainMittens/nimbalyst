# Bug Echo report on resumed workers and missing wake-ups

**21 December 2026 · Nimbalyst fork · `9d660de75`**

One confirmed defect can leave a Claude Code conversation idle while the lead expects another result. The scan found no independent copy of this defect among the other matches. This accounts for one observed way a chat can stall. Other causes and providers remain possible.

## Follow-up verification

The approved change in [systemTaskChunks.ts](../../packages/runtime/src/ai/server/providers/claudeCode/systemTaskChunks.ts:219) uses the existing Claude Agent SDK contract and native string ordering. The hand-written change is limited to Nimbalyst's task tracking and duplicate handling, since the SDK supplies events and leaves the decision to wait to the host. No dependency was added. The low-priority patch guard remains in place. Its optional documentation change was deferred.

The [Vitest regression cases](../../packages/runtime/src/ai/server/providers/claudeCode/__tests__/subagentDrain.test.ts:602) use a small hand-written event sequence to reproduce the timing without launching paid workers. Three cases failed on the original source. With the fix, all 100 focused tests passed, and the same replay kept A's second run open and recorded one new completion. Replaying the first run still produced zero new completions. Type checking passed across all 40 workspaces. The full suite passed 2,415 files and skipped eight. All 18 files that failed in the sandbox passed on a targeted retry with local server permissions (265 tests). The installed desktop app has not been retested.

The findings below retain the original source locations and snippets from `9d660de75`.

## Evidence

The installed app logged three ignored starts in two Claude Code chats. Each coincided with a successful resume and a background task update. In the clearest case on 21 December, the first run finished at 06:02:11 Eastern. At 06:02:24 the same worker resumed with a different run ID. The provider logged `start after end ignored`. At 06:02:37 the lead ended its turn waiting for a correction. The next message was the user's status request at 07:45:44. The logs establish the missed start. They do not establish when the worker itself finished.

An in-memory replay called the current reducer and teardown predicate with synthetic background agent events. Each case began with worker A completing run 01 and a single notification being consumed. The replay then sent the indicated start, checked the wait decision with no other work, and supplied a completion even if the wait decision was false.

| Second start | State after start | Keep waiting | New notifications |
|---|---|---|---|
| A, run 01 again | completed | No | 0 |
| **A, run 02** | **completed** | **No** | **0** |
| B, run 02 | running | Yes | 1 |

## Pattern and scope

- Joshua confirmed the user-described pattern. Pre-fix validation is inapplicable. The report lives in `.agents/research/`. The build manifest is [package.json](../../package.json). No build was required.
- The failure requires a retained terminal record, reuse of the worker ID for a later run, and a decision based solely on that record. With no other running work or queued result, the lead can stop waiting.
- The correct rule is to apply terminal status and duplicate suppression per run. The installed Claude Agent SDK defines optional run IDs on [sdk.d.ts:7071](../../node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts:7071) for starts and [sdk.d.ts:6986](../../node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts:6986) for notifications. For the same task, newer IDs sort later by plain string comparison. Older CLIs may omit them.
- Ripgrep scanned 351 distinct production TypeScript files covering AI providers, protocols, server entry points and selected desktop session services, IPC, state and presentation. The command below excludes tests, fixtures, comments and a type-only match. Of 33 raw hits, 17 executable lines remained. Each was read in context. A second search for `run_id`, `resumedAgentId` and `background_tasks_changed` found no run-aware reference implementation in this scope.

```sh
rg -n '(?:\b(?:prior|existing|current|previous|prev|task|old|entry)\??\.status\s*(?:!==?\s*["\x27]running|===?\s*["\x27](?:completed|failed|stopped))|(?:[Tt]asks|[Aa]gents|[Rr]uns)\.(?:has|get)\((?:chunk\.)?(?:task_id|taskId|agentId|runId)\)|\bshouldApplyTaskUpdatedStatus\(|\b(?:task_started|background_tasks_changed)\b)' -g '*.ts' -g '!**/__tests__/**' -g '!*.test.ts' -g '!**/__fixtures__/**' packages/runtime/src/ai/server/providers packages/runtime/src/ai/server/protocols packages/electron/src/main/services/ai packages/electron/src/main/services/session packages/electron/src/main/ipc/*Session*.ts packages/electron/src/renderer/store/listeners/session*ts packages/electron/src/renderer/store/atoms/session*.ts packages/electron/src/main/services/{sessionCurrentTasksTrim,AgentMessagesBackfill,externalSessions/CodexSource}.ts packages/electron/src/renderer/{store/atoms/agentMode,components/AgentMode/taskPresentation}.ts packages/runtime/src/ai/server/*.ts | grep -Ev ':[0-9]+:[[:space:]]*(//|/\*|\*|\| \{ kind:)' | sort -u
```

## Summary

| BUG | WATCH | OK | REVIEW | Total |
|---|---|---|---|---|
| 1 | 1 | 15 | 0 | 17 |

## BUG findings

| # | Finding | Urgency | Risk of fixing | Risk of not fixing | ROI | Blast radius | Fix effort | Status |
|---|---|---|---|---|---|---|---|---|
| 1 | A completed worker hides its next run | HIGH | High | High | Excellent | 2 files | Medium | Fixed |

### 1. A resumed worker stays completed

[systemTaskChunks.ts:222](../../packages/runtime/src/ai/server/providers/claudeCode/systemTaskChunks.ts:222)

```ts
    const prior = tasks.get(chunk.task_id);
    // Terminal is absorbing: a start that arrives after the task ended (its
    // notification overtook it, or it was reaped) must not make it running
    // again, or the drain waits for a task that already finished (V1-21).
    if (prior && prior.status !== 'running') {
      log(`[CLAUDE-CODE] SUBAGENT_TASK start after end ignored: id=${chunk.task_id} status=${prior.status}`);
      // Its background evidence still counts: it releases a result held for
      // lack of it, once (V1-22).
      return chunk.is_backgrounded === true && recordBackgroundEvidence(prior, notifications);
```

The hand-written reducer assumes a task ID is single-use at [systemTaskChunks.ts:156](../../packages/runtime/src/ai/server/providers/claudeCode/systemTaskChunks.ts:156). The guard returns before it creates a running entry. The previous run's notification flag can also suppress the new result at [systemTaskChunks.ts:291](../../packages/runtime/src/ai/server/providers/claudeCode/systemTaskChunks.ts:291). These are consequences of the same identity error. The provider passes the active map to this reducer at [ClaudeCodeProvider.ts:3338](../../packages/runtime/src/ai/server/providers/ClaudeCodeProvider.ts:3338), counts running work at [ClaudeCodeProvider.ts:2271](../../packages/runtime/src/ai/server/providers/ClaudeCodeProvider.ts:2271) and decides whether to wait at [ClaudeCodeProvider.ts:2000](../../packages/runtime/src/ai/server/providers/ClaudeCodeProvider.ts:2000).

**Suggested fix** Store the SDK run ID with each tracked task. Start fresh per-run state on a provably newer start, including counters, background evidence and notification flags. Reject older frames before mutation. Preserve same-run duplicate protection, notification-before-start handling and conservative handling of missing IDs. A simple removal of the guard could revive completed work or cause duplicate paid continuations.

**Regression checks** Extend the existing Vitest cases at [subagentDrain.test.ts:585](../../packages/runtime/src/ai/server/providers/claudeCode/__tests__/subagentDrain.test.ts:585). Cover a second run with exactly one wake, repeated and out-of-order starts, stale progress, patches and completions from the older run, missing IDs, and a notification arriving before its own start. Preserve shell acknowledgement handling and foreground suppression. The two-file estimate covers the reducer and its test suite.

## WATCH findings

| # | Finding | Urgency | Risk of fixing | Risk of not fixing | ROI | Blast radius | Fix effort | Status |
|---|---|---|---|---|---|---|---|---|
| 2 | A status patch must respect the current run | LOW | Low | Low | Good | 1 file | Trivial | Deferred |

### 2. Preserve the late-patch safeguard

[systemTaskChunks.ts:353](../../packages/runtime/src/ai/server/providers/claudeCode/systemTaskChunks.ts:353)

```ts
    // settling on the (earlier) terminal patch exits the drain loop before the
    // notification is read, and the wake continuation never fires.
    // Terminal is absorbing: a late patch neither revives an ended task nor
    // rewrites how it ended (V1-21).
    const ended = existing.status !== 'running';
    const mapped = mapTaskUpdatedPatchStatus(patch.status);
    if (!ended && shouldApplyTaskUpdatedStatus(mapped, draining)) {
      existing.status = mapped!;
    }
```

This is correct for late updates within a run. A patch alone is insufficient evidence of a fresh launch, and an early terminal patch during a wait must leave room for the result notification. Document that the guard applies within the current run and that the reducer must check run identity before applying any patch fields. No separate behavior change is recommended here.

## OK findings

- [AgentMessagesBackfill.ts:406](../../packages/electron/src/main/services/AgentMessagesBackfill.ts:406) classifies historical transient rows for cleanup.
- [CodexSource.ts:923](../../packages/electron/src/main/services/externalSessions/CodexSource.ts:923) marks imported conversation boundaries.
- [ClaudeCodeProvider.ts:1861](../../packages/runtime/src/ai/server/providers/ClaudeCodeProvider.ts:1861) adds background evidence for shell launches and forwards the event.
- [ClaudeCodeTranscriptAdapter.ts:469](../../packages/runtime/src/ai/server/providers/claudeCode/ClaudeCodeTranscriptAdapter.ts:469) forwards the original task event with its fields intact.
- [subagentDrain.ts:96](../../packages/runtime/src/ai/server/providers/claudeCode/subagentDrain.ts:96) limits foreground result settlement to running tasks.
- [subagentDrain.ts:188](../../packages/runtime/src/ai/server/providers/claudeCode/subagentDrain.ts:188) controls patch timing while waiting for a final result.
- [subagentDrain.ts:431](../../packages/runtime/src/ai/server/providers/claudeCode/subagentDrain.ts:431) lists tasks already known to be running.
- [subagentDrain.ts:497](../../packages/runtime/src/ai/server/providers/claudeCode/subagentDrain.ts:497) chooses a timeout from the running set.
- [systemTaskChunks.ts:95](../../packages/runtime/src/ai/server/providers/claudeCode/systemTaskChunks.ts:95) selects finished entries for bounded retention.
- [systemTaskChunks.ts:176](../../packages/runtime/src/ai/server/providers/claudeCode/systemTaskChunks.ts:176) passes an acknowledged shell start through with background evidence.
- [systemTaskChunks.ts:179](../../packages/runtime/src/ai/server/providers/claudeCode/systemTaskChunks.ts:179) avoids synthesizing a second shell entry on a non-start event. The caller still processes the event.
- [systemTaskChunks.ts:217](../../packages/runtime/src/ai/server/providers/claudeCode/systemTaskChunks.ts:217) routes starts without filtering by history.
- [systemTaskChunks.ts:218](../../packages/runtime/src/ai/server/providers/claudeCode/systemTaskChunks.ts:218) locates the previous task. Its lookup is necessary to compare runs. Finding 1 covers the decision that follows.
- [systemTaskChunks.ts:249](../../packages/runtime/src/ai/server/providers/claudeCode/systemTaskChunks.ts:249) locates the task for non-start events. Finding 1 covers the missing run comparison before applying those events.
- [systemTaskChunks.ts:355](../../packages/runtime/src/ai/server/providers/claudeCode/systemTaskChunks.ts:355) defers terminal updates during a wait so the result can arrive.

## REVIEW findings

None outstanding among the 17 matches.

## Methods and limits

Nimbalyst's log and query tools provided the local timeline. Git verified that the provider and reducer were unchanged between installed revision `17b71449d` and the reviewed revision. Codebase Memory supplied the call graph and best-effort coverage checks. Direct reads covered the two partially indexed remote session lines and the excluded SDK declarations. The search is limited to the listed files and expressions.

The replay used Node.js, the existing jiti loader, native Map and the project's own task reducer and drain helper. The only hand-written verification code supplied the three event sequences to isolate the identity change without starting real workers. The follow-up used the existing Vitest suite. No installer was produced.
