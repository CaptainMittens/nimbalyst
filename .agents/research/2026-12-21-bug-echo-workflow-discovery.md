# Bug Echo · Workflow discovery and refresh

**21 December 2026 · Electron desktop · Nimbalyst fork · `110108bb2`**

The four reusable drafts are valid Planning sheets. The active workflow list only reads sheets named for a local coordinator session. A refresh cannot turn a draft into a running workflow. Two independent display defects affected workflows that qualified for the list.

## Follow-up verification

The approved [picker changes](../../packages/electron/src/renderer/components/UnifiedAI/SessionWorkflowPicker.tsx:95) reuse React effects, the existing Jotai session change signal and browser visibility, focus and timer APIs. The hand-written scheduling logic coalesces changes while the dropdown is mounted and permits one read at a time. The [toolbar](../../packages/electron/src/renderer/components/UnifiedAI/SessionWorkflowPicker.tsx:205) keeps the latest matching title locally so that a list read never writes session membership. The app-specific scope checks protect against late reads from another session or project.

Two regression cases reproduced both failures before the edit. After the change, all 92 focused tests passed. The [picker tests](../../packages/electron/src/renderer/components/UnifiedAI/__tests__/SessionWorkflowPicker.test.tsx:27) cover event batching, focus, reconciliation, delayed responses, visibility, cleanup, scoped titles and unchanged membership. Type checks passed across 40 workspaces. The full suite passed 23,443 tests with 44 skipped. The findings, line numbers and snippets below describe the original source at `110108bb2`. No template import was added.

## Results

| BUG | WATCH | OK | REVIEW | Candidates |
| --- | --- | --- | --- | --- |
| 2 | 0 | 22 | 0 | 24 |

| # | Finding | Urgency | Risk of fixing | Risk of leaving | ROI | Blast radius | Effort | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Open picker misses changes | Medium | Medium | Medium | Good | Picker and tests | Small | Fixed |
| 2 | Toolbar retains an old title after a fresh read | Medium | Low | Medium | Excellent | Picker and tests | Small | Fixed |

### 1 · Open picker misses changes

[SessionWorkflowPicker.tsx:50](../../packages/electron/src/renderer/components/UnifiedAI/SessionWorkflowPicker.tsx:50) and [SessionWorkflowPicker.tsx:90](../../packages/electron/src/renderer/components/UnifiedAI/SessionWorkflowPicker.tsx:90)

```tsx
    void load().catch(() => {
      if (!disposed) setNotice('Could not load workflows. Reopen to try again.');
    });
    return () => {
      disposed = true;
    };
  }, [workspacePath, selected]);
```

The menu reads on mount and when its project or selected coordinator changes. A session change or window focus event leaves an already open list untouched. A newly saved workflow is absent until the menu reopens. A removed workflow can remain selectable, although the host checks it again on submission.

**Suggested fix.** Keep the on-demand mount. While the menu is open, coalesce relevant changes and refresh on focus. Include periodic reconciliation for external file edits. Follow the scheduling and cleanup pattern in [useLiveCommandCenter.ts:53](../../packages/electron/src/renderer/components/TrackerMode/useLiveCommandCenter.ts:53) and [useLiveCommandCenter.ts:76](../../packages/electron/src/renderer/components/TrackerMode/useLiveCommandCenter.ts:76). Fetch only the current project and discard superseded responses. Test additions, removal, late responses and listener cleanup. Closed transcripts should perform no background scans.

### 2 · The toolbar and menu disagree after a rename

[SessionWorkflowPicker.tsx:74](../../packages/electron/src/renderer/components/UnifiedAI/SessionWorkflowPicker.tsx:74) and [SessionWorkflowPicker.tsx:155](../../packages/electron/src/renderer/components/UnifiedAI/SessionWorkflowPicker.tsx:155)

```tsx
          const doc = parseRunSheet(markdown);
          return doc.isRunSheet ? [{ id, title: doc.title || owner.title || id, owner: owner.title }] : [];
        })
        .sort((a, b) => a.title.localeCompare(b.title));
      setChoices(options);
```

The host stores the title when the session joins at [RunSheetHandlers.ts:255](../../packages/electron/src/main/ipc/RunSheetHandlers.ts:255). The [membership atom](../../packages/electron/src/renderer/store/atoms/sessions.ts:761) exposes this snapshot. A fresh list correctly resolves the new title, but only the menu sees it. The toolbar still uses the original value. The [last known title](../../packages/electron/src/shared/runSheet.ts:36) is useful before the first read. After a successful read it can contradict the selected entry.

**Suggested fix.** Display the latest matching title from a successful read, scoped by workspace, session and coordinator. Use the existing metadata as a fallback. Follow the live title lookup in [commandCenterSessions.ts:181](../../packages/electron/src/renderer/components/TrackerMode/commandCenterSessions.ts:181). Keep membership writes exclusive to an explicit join or leave. Test rename, menu close, selection changes and missing sheets.

## Why the four templates do not appear

The active reader indexes only `nimbalyst-local/orchestration/<session-id>.md` beneath a workspace or its owning worktree. The [four drafts](../../nimbalyst-local/plans/workflows/README.md) are under `nimbalyst-local/plans/workflows/`. The builder provides a blank design, an example and starting tasks from active sessions. It has no reusable-template source in this path.

**Feature gap.** Expose templates separately in both views. Starting a template should make a fresh working copy for an eligible coordinator, preserve the original and avoid overwriting an existing sheet. A title or arbitrary file path must never stand in for a session ID. Keep joining, scheduling and sending messages separate.

## Evidence

Two isolated Vitest probes passed using the current source. They were supplied in memory through Vite. No desktop session was modified and the packaged app was not exercised.

1. The native parser accepted all four draft files. In a temporary project the reader returned zero active workflows with the four drafts in their original relative folder, zero after copying one to the active folder with an unmatched name, and one after copying the same bytes to the coordinator’s exact filename. The temporary project was removed.
2. React Testing Library and jsdom mounted the real picker with a Jotai store and simulated session-list responses. The first response contained **Original**. After adding **Added** and changing the title to **Renamed**, a session-list change plus window focus and a 600 ms wait left one read and the old list. Reopening made a second read. The menu displayed **Added** and selected **Renamed**, while the toolbar still displayed **Original**. The 600 ms wait exceeds the board’s 250 ms batch delay. The source confirms the picker has no reconciliation timer.

## Correct matches

| Site | Reason |
| --- | --- |
| [RunSheetHandlers.ts:7](../../packages/electron/src/main/ipc/RunSheetHandlers.ts:7) | Imports the shared directory constant. |
| [RunSheetHandlers.ts:70](../../packages/electron/src/main/ipc/RunSheetHandlers.ts:70) | Rechecks the exact saved content before a task edit. |
| [RunSheetHandlers.ts:203](../../packages/electron/src/main/ipc/RunSheetHandlers.ts:203) | Creates the active directory under the validated root. |
| [RunSheetHandlers.ts:251](../../packages/electron/src/main/ipc/RunSheetHandlers.ts:251) | Revalidates the coordinator sheet before joining. |
| [RunSheetHandlers.ts:289](../../packages/electron/src/main/ipc/RunSheetHandlers.ts:289) | Restricts log reads to the resolved sheet. |
| [SessionHandlers.ts:480](../../packages/electron/src/main/ipc/SessionHandlers.ts:480) | Requests fresh Planning data after the shared session query. |
| [runSheetDiscovery.ts:18](../../packages/electron/src/main/services/runSheet/runSheetDiscovery.ts:18) | Imports the directory and frontmatter rules. |
| [runSheetDiscovery.ts:60](../../packages/electron/src/main/services/runSheet/runSheetDiscovery.ts:60) | Constructs the eligible local session list. |
| [runSheetDiscovery.ts:76](../../packages/electron/src/main/services/runSheet/runSheetDiscovery.ts:76) | Reads the intended active directory per root. |
| [runSheetDiscovery.ts:79](../../packages/electron/src/main/services/runSheet/runSheetDiscovery.ts:79) | Verifies the resolved directory stays under the intended root. |
| [runSheetDiscovery.ts:183](../../packages/electron/src/main/services/runSheet/runSheetDiscovery.ts:183) | Maps a session or its worktree to one owned sheet. |
| [runSheetService.ts:6](../../packages/electron/src/main/services/runSheet/runSheetService.ts:6) | Resolves project worktrees for the active listing. |
| [runSheetService.ts:14](../../packages/electron/src/main/services/runSheet/runSheetService.ts:14) | Delegates to the shared reader. |
| [SessionCommandCenter.tsx:68](../../packages/electron/src/renderer/components/TrackerMode/SessionCommandCenter.tsx:68) | Connects the board to live project snapshots. |
| [WorkflowBuilder.tsx:214](../../packages/electron/src/renderer/components/TrackerMode/WorkflowBuilder.tsx:214) | Derives existing task choices from current records. A successful save requests refresh at line 414. |
| [commandCenterSessions.ts:282](../../packages/electron/src/renderer/components/TrackerMode/commandCenterSessions.ts:282) | Reads a new snapshot for requested projects. |
| [commandCenterSessions.ts:290](../../packages/electron/src/renderer/components/TrackerMode/commandCenterSessions.ts:290) | Explicitly requests Planning data. |
| [useLiveCommandCenter.ts:13](../../packages/electron/src/renderer/components/TrackerMode/useLiveCommandCenter.ts:13) | Limits live reads to the active, visible board. |
| [useLiveCommandCenter.ts:53](../../packages/electron/src/renderer/components/TrackerMode/useLiveCommandCenter.ts:53) | **Reference for 1.** Batches reads and reconciles events, focus and a 30-second timer. |
| [useLiveCommandCenter.ts:57](../../packages/electron/src/renderer/components/TrackerMode/useLiveCommandCenter.ts:57) | Publishes the completed snapshot and processes pending changes. |
| [SessionWorkflowPicker.tsx:23](../../packages/electron/src/renderer/components/UnifiedAI/SessionWorkflowPicker.tsx:23) | Mounting the menu on demand avoids background work per transcript. |
| [runSheet.ts:4](../../packages/electron/src/shared/runSheet.ts:4) | Names the active directory. Changing it would break existing workflows. |

## Scan record

The user described and confirmed the discovery and refresh pattern. A pre-fix diff was unnecessary. The baseline had one unrelated untracked harness. User accepted risk of uncommitted changes. The harness was excluded. A [package manifest](../../package.json) is present. No build was run. Output directory is `.agents/research/`.

Ripgrep scanned 232 production TypeScript and TSX files in the listed desktop scope. The initial search and repeat produced the same 24 file-and-line matches. No earlier Bug Echo fix commit matched the history filter. No matches were excluded. Each site was checked in context. The codebase-memory index predated recent picker and builder changes and excluded local drafts. Current source reads and the live test inputs determined the findings.

```sh
rg -n 'includeRunSheets:\s*true|\b(readProjectRunSheets|listProjectRunSheets|useLiveCommandCenter|readCommandCenter)\(|\bRUN_SHEET_DIR\b|plans/workflows|\bworkflowTemplates\b|\b(?:const|function) (?:starts|WorkflowOptions)\b|\bsetChoices\(options\)|\bsetSnapshot\(next\)' packages/electron/src/{renderer/components/{TrackerMode,UnifiedAI},main/{services/runSheet,ipc},renderer/store/atoms/{runSheet,commandCenterRequest}.ts,shared/runSheet.ts} -g '*.ts' -g '*.tsx' -g '!**/__tests__/**' -g '!*.test.*' | sort
```

**Libraries and hand-written work.** Nimbalyst’s run-sheet parser and discovery service checked eligibility. Vite and Vitest loaded the app code. React Testing Library, jsdom and Jotai exercised the UI. Hand-written test fixtures supplied the rename and session-change sequence and a disposable filesystem example because those inputs span UI state and disk discovery. The audit added no dependencies, runtime code, session assignments or scheduled handoffs.
