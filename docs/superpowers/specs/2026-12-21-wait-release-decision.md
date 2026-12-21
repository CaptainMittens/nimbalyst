Decision read: nimbalyst-forked at 9d660de75.

# Architecture decisions

## Close the `claude` process of a session that waits too long for an answer

**Status:** Accepted. The owner approved the design on 2026-12-20. The build has not started.

**Sources:** the design `docs/superpowers/specs/2026-12-20-session-wait-memory-design.md` and the build plan `docs/superpowers/specs/2026-12-20-session-wait-memory-plan.md`. Each number below comes from the design. The design author measured the numbers on 2026-12-20.

### Context

- A Claude Code session that asks the user a question keeps its `claude` process until the user answers.
- No timer ends the wait. A heartbeat keeps the question call alive (`packages/electron/src/main/mcp/tools/interactivePromptKeepalive.ts:20`).
- One measured session waited 3 h 48 min. Its process and its 4 MCP helpers held 351 MB in total.
- The Claude Agent SDK runs one subprocess for each session. Nimbalyst cannot run the agent inside its own process.
- Only the end of the process returns its memory. Nimbalyst cannot shrink a live process from outside.
- The owner answered 60% of 77 sampled questions within 5 minutes. The other 40% took longer, and 19% took more than 1 hour.
- The session must keep its full context. A late answer must continue the same conversation.

### Decision

Nimbalyst closes the process of a waiting session after a set time. The design calls this step "wait release".

- The scope is Claude Code SDK sessions, and two question tools: Nimbalyst `AskUserQuestion` and Nimbalyst `PromptForUserInput`.
- A timer starts when a question starts to wait. The default time is 5 minutes.
- An answer before the end of the timer works as today, in the same turn and the same process.
- At the end of the timer, Nimbalyst closes the process only when no other work lives in the process: no background command, no sub-agent and no teammate. Otherwise the timer starts again.
- The release is invisible. The question card stays open and answerable. The session stays in the lists of sessions that wait.
- A release is not a turn end. Nimbalyst sends no `session:completed`, `session:error` or `session:interrupted` event. A parent session gets no report. No queued message starts.
- A late answer starts a new turn with the stored `providerSessionId`, so the conversation resumes with its full history. This holds for each answer path: the desktop card, the phone and a parent session.
- A new setting, "Free memory while a session waits for your answer", has 4 values: 5 minutes (default), 15 minutes, 60 minutes and Never.

Why: this approach fits the measured answer times. The 60% of fast answers stay instant. The 40% of slow answers give back about 350 MB each. Nimbalyst also has part of the approach already: a late answer on the desktop card starts the session again.

```mermaid
flowchart LR
    Q[Question asked] --> W[Wait with process]
    W -->|Answer in time| S[Same turn]
    W -->|Time is up| C{Other work?}
    C -->|Yes| W
    C -->|No| R[Process closes]
    R -->|Late answer| N[New process, full history]
```

### Alternatives

| Option | Result | Why not picked |
|:--|:--|:--|
| A. Close after a wait | Fast answers stay instant. Slow waits return memory. | Picked. |
| B. Close at once | Saves the most memory. | Each answer starts slower, also the 60% that come within 5 minutes. The behavior changes for every user. |
| C. Close when memory is low | Closes only under memory pressure. | The rules are guesses and are hard to test. The processes stay on most days. |

### Consequences

Benefits:

- Each released session returns about 350 MB. The basis is one measured session, so this number is an estimate.
- Fewer `claude` processes show in Activity Monitor.
- The user sees no new step and no new confirmation.

Costs:

- A late answer starts as a new message starts. A new process must load the history, so the reply comes slower than an instant answer.
- Nimbalyst gets a new "released" state. The sweep, Stop, the turn start and the queue must read that state. 18 files name `session:completed`, and the builder must check each one.
- The phone path and the parent-session path need new code to start a turn after a late answer. Today they save the answer and start no turn.

Risks that the build must prevent:

- A lost answer, or one answer that starts two turns.
- A model step at the release, for example a "timed out" reply.
- A stopped background command, sub-agent or teammate.
- A card that shows "Cancelled".

Follow-up work:

- The first build task is a failing test and a short spike. The spike picks how to close the process with no model step: `Query.interrupt()`, a hook result with `continue: false`, or an MCP result with `_meta['claude/endTurn']`.
- Check how voice answers reach a session.
- Add a `docs/FEATURE_INVENTORY.md` entry and a CHANGELOG line at commit time.
- Open point for the owner: must a session with an open question stay in the lists after an app restart? Today the session leaves the lists.
- Open point for the owner: offer the change to upstream Nimbalyst after the feature works in the fork?

Out of scope: the 48 extension helper processes (995 MB), the commit proposal, plan approval, tool permission, the built-in `AskUserQuestion` tool, other providers, and `claude-code-cli` terminal sessions.
