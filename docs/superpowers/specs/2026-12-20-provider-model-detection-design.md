Design read: branch `feat/provider-model-detection` at `edd53821e`.

# Provider model detection: design

**Status:** Approved by the owner on 2026-12-20. The owner chose the approach and answered the one open question the same day.
**Date:** 2026-12-20
**CR:** 4
**Sources:** `docs/research/2026-12-20-provider-model-detection.md` (cited below as "research §N"). UI mockup: `nimbalyst-local/mockups/provider-model-detection.mockup.html` in the main checkout (local only, not committed).

Paths start at the repository root. `R` means `packages/runtime/src/ai`. `E` means `packages/electron/src`. Line numbers come from commit `edd53821e`.

## 1. Intent

- Nimbalyst shows a model in the session picker only when the code knows the model. 5 of 12 model sources use a hand-made list.
- When a provider adds a model, users cannot pick it until someone edits the code and ships a release.
- Example: Claude Code offers 15 models today. Nimbalyst knows 13 and rejects `claude-mythos-5-2` and `claude-mythos-5-1` (research §1.5, §2.1).
- The aim: each provider reports the models that its own tool or API offers now. Nimbalyst shows them with no code change.
- The users: everyone who picks a model for a session, on any provider.

## 2. Goals

1. Each source gets its list from its own tool or API, where that tool can report one.
2. A newly found model goes straight into the session picker with a New tag (owner decision, 2026-12-20).
3. The app starts at once with the last saved list and checks in the background.
4. A failed check never empties or shortens a list.
5. The picker and Settings show where each list came from and whether the last check worked.
6. A change found in the background reaches an open picker with no restart.

## 3. Non-goals

- No public model catalog (models.dev, the LiteLLM map) in this round. Prices and context sizes stay as they are.
- No change to how a turn runs, apart from accepting the new ids.
- No change to the `-1m` (1M context) rows. They stay hand-made (research §2.4).
- No new provider.
- No way to type in a model id by hand, beyond today's `modelPicker` rows for Claude.

## 4. Anti-goals

These make the work a failure even if it runs:

- The picker fills with models that cannot chat: embeddings, speech, image, moderation.
- A check blocks app start, the picker or a turn.
- A check spends tokens, or shows a consent prompt that the user did not ask for.
- A failed check removes a model that a user or a saved session uses.
- A setting that works today starts to work differently: the enabled list, the hidden list, the default model, or custom `modelPicker` rows. The project rule "never add restrictions nobody asked for" applies.

## 5. Constraints

- Rule 1: use declared libraries. Add no dependency without the owner's yes. `zod` is declared in `packages/electron` and `packages/extension-sdk`, not in `packages/runtime`.
- Runtime code cannot import Electron main. Main injects the load and save functions, as OpenCode does (`configureOpenCodeModelCatalog`, `E/main/index.ts:2295-2312`).
- API keys come only from Nimbalyst settings, never from `process.env`. The saved list never holds a key or a hash of a key.
- Every runtime behavior change ships with a unit test. Main-process start and IPC changes get the failing test first.
- Saved ids must keep their meaning. Example: `claude-code:opus-1m`, a common default model.
- Update `docs/AI_PROVIDER_TYPES.md:48` ("Unknown non-custom ids still throw") and `docs/FEATURE_INVENTORY.md`.

## 6. Approaches

| Approach | Trade-off | Result |
|:--|:--|:--|
| A. Grow the existing lookups. Each provider asks its own tool. Add 4 shared parts: a saved list, a New tag, a status per source and a live update. | The check code stays in each provider file. Each provider must call the shared parts. | Chosen by the owner on 2026-12-20. It fixes the 5 hand-made sources and leaves the 7 working ones in place. |
| B. One new central detection service with a plug-in per provider. | It rewrites the 7 sources that already work. A bigger change with more risk. | Not chosen. |
| C. A public catalog (models.dev) as the main source. | It lists what exists, not what the user's plan or install allows. It needs the network. | Not chosen. A possible later add-on for prices and context sizes. |

## 7. How it works

```mermaid
flowchart LR
  T[Provider tool] -->|check| L[Provider lookup]
  L -->|success| S[Saved list]
  L -->|failure| K[Keep last list]
  S --> N[First-seen record]
  N --> E[Announce event]
  E --> P[Picker and Settings]
  K --> P
```

### 7.1 Where each list comes from

| Source | How it checks | Fallback order |
|:--|:--|:--|
| Claude Agent (`claude-code`) and Claude Code CLI (`claude-code-cli`) | An idle SDK `query()`, then `supportedModels()` (research §1.8). It uses the binary, the auth method and the environment that sessions use: subscription login, API key, Bedrock, Vertex or a gateway (Electron's `AIService` picks the auth method). Options: `settingSources: []`, `strictMcpConfig: true`, `persistSession: false`, an empty temp folder as `cwd`, a hard timeout. It sends no prompt, so it spends no tokens. | Saved list, then the variant tables in `R/modelConstants.ts` |
| Claude Chat (`ClaudeProvider`) | `models.list()` on the `@anthropic-ai/sdk` client (`ClaudeProvider.ts:5` imports it), with the key from settings | Saved list, then `CLAUDE_MODELS` (`ClaudeProvider.ts:952`) |
| OpenAI (`OpenAIProvider`) | The existing `openai.models.list()` (`OpenAIProvider.ts:635`). Replace the known-name allow filter (`:639-643`) with a block list of non-chat families. | Saved list, then today's list |
| Codex (`openai-codex`) | The existing `model/list` (`R/server/protocols/codexAppServer/modelCatalog.ts:112`). Keep the `hidden` filter. Keep `persistent` and log any unknown effort level (research §3.4). | Saved list, then `FALLBACK_MODELS` |
| Gemini (`antigravity-gemini-agent`) | The existing `agy models` call (research §4). Tell "needs sign-in" apart from "failed". | Saved list, then the default row |
| Copilot (`copilot-cli`) | ACP. Read the `configOptions` entry with category `model` from each real `session/new` reply (research §5). `CopilotACPProtocol` already keeps the whole reply (`R/server/protocols/CopilotACPProtocol.ts:226`). Before the first Copilot session, the list is the saved list or the default row. Send the pick with `session/set_config_option` through the existing `sendRequest` (`:163`); copy the option logic from `CodexACPProtocol.ts:1480-1550`. No `session/options` in this round: `@agentclientprotocol/sdk` 0.20.0 has no call for it, and a version bump is a separate decision. | Saved list, then `copilot-cli:default` |
| Extension agents | The `dynamic` contract that the SDK already declares: an optional `listModels()` on `AgentProtocol` and on both bridges. Call it only when the registry entry is `active`, so a check never raises the consent prompt (research §6.3). Until the first active session, show the manifest `models`, or one "(default)" row when the manifest has none, so the user can start that first session. Add no new validator rejection: a missing or unknown `modelDiscovery` counts as `static`. | Saved list, then the manifest `models` |
| OpenCode, Grok, Cursor, LM Studio, OpenAI-compatible | Already live. Add the status, the saved list (OpenCode has one already) and the announce event. | Saved list, then today's fallback |

### 7.2 Accepting new Claude ids

- Accept any full id that starts with `claude-` as a verbatim id (research §2.2, §2.6). A typo then fails at the API, not at load time.
- The 16 touch points are in research §2.2. Each row there names its change.
- Labels: use the detected `displayName` first, then a label made from the id. Never fall back to "Sonnet".
- Effort levels: take them from `supportedEffortLevels`. Copy them onto the `-1m` rows.
- Alias rows (`opus`, `sonnet`, `haiku`, `fable`) take their pin from the detected `resolvedModel`, so they follow each new version. A saved session on an alias moves with it. The fixed rows keep the older versions.
- Hide the SDK's `default` row. Nimbalyst has its own default-model setting.
- `custom/` rows from `modelPicker` stay. When a custom row names a model that detection also reports, the picker shows the detected row only. A saved session on the custom id keeps working.
- The variant tables in `R/modelConstants.ts` become a fallback list only. When a detected list exists, a built-in row that the list does not report leaves the picker (section 7.3, owner decision). A `-1m` row stays while its base row stays.
- The phone catalog (`E/main/services/sync/mobileModelCatalog.ts:89-92`) adds the detected ids.

### 7.3 Saved list

Follow research §7.3:

- A dedicated store named `model-catalog`, through `PrivateSettingsStore` (`E/main/utils/privateSettingsStore.ts`).
- One record per provider: `{ version, provider, cacheKey, refreshedAt, models }`. Store the provider's normalized records, not the final rows, so label fixes apply to old data.
- Cache key: the binary path and version, plus the auth method and the login identity where the tool reports one. For an API source: the base URL and whether a key is set, never the key. For an extension: the extension id and version.
- Keep `firstSeen` (section 7.4) in its own record per provider, outside the cache key. A new CLI version or a new login replaces the cached list but keeps `firstSeen`, so a model that arrives with an update still gets its New tag.
- Check the record on read with `zod`, in the Electron loader. A record that fails the check counts as "no saved list". It never throws into the picker.
- Serve a list older than 24 h, marked stale. Save only after a full success. Drop a record with a different version.
- The picker shows only what each tool lists (owner decision, 2026-12-20). The rule covers built-in rows too. Example: the Claude Agent `sonnet-4-6` row, which the SDK does not list (research §1.4). When no detected list exists, fresh or saved, the picker shows the built-in list in full, as today.
- When detection stops reporting a model that the user uses (the default model, or a model in an explicit enabled list), keep it in the list, marked `unavailable` (`R/server/types.ts:418`). Settings shows it as "No longer offered" with a Remove button. The same rule keeps a built-in row that the user uses.
- A saved session on a dropped model keeps its id, and its turns run as before. No check runs before a message.
- Read the store once at start and keep the lists in memory. Write only when a list changes.

### 7.4 New tag

- `firstSeen` maps each model id to the date it first appeared, per provider. It lives apart from the cached list (section 7.3).
- New applies to every provider, OpenCode and LM Studio included (owner decision). OpenCode's `firstSeen` is per provider and shared across workspaces.
- The first successful check for a provider after this ships records every id silently. No New tags appear on day one.
- A later check that finds an id not in `firstSeen` marks it New. The model shows in the picker at once.
- The tag clears when the user picks the model once, or 7 days after the model first appeared.
- Settings shows a banner per provider ("1 new model: …"). Dismissing the banner clears the banner only.

### 7.5 Enabled and hidden models

- A model that the user hid (`hiddenModels`) stays hidden.
- A model found after the user chose an enabled list (`models`) joins that list. Claude already has the hook: `reconcileClaudeCodeModels(models, known, detectedIds)` (`E/main/services/ai/claudeCodeModelReconcile.ts:39-55`). Apply the same rule to every provider.
- Models that the vendor hides stay hidden: Codex `hidden`, and the retired models that the Anthropic list leaves out. This is today's behavior.

### 7.6 When checks run

- App start: show the saved lists at once. Then check each enabled source in the background, one after another, to keep start-up load low.
- Picker open: a source whose list is older than 1 hour gets a background check (the existing stale-while-revalidate path, `ModelRegistry.ts:91-106`).
- A click on "Check now", "Check for models" or "Check all now" runs an explicit check. `ai:clearModelCache` stays the trigger (`registerModelHandlers.ts:95-98`).
- A login change or a CLI path change starts a check for that source.
- The setting "Check for new models automatically" (All models page) is on by default. When it is off, checks run only on a click.
- Copilot runs no check of its own. Its list updates each time a Copilot session starts.
- No check runs inside a render path. Every check has a hard timeout. The slowest Claude run took 3.88 s; `agy` uses 10 s.

### 7.7 Status per source

- Each provider lookup returns its list, a status and a `checkedAt` time.
- Statuses (from the mockup): Checking, Up to date, New models found, Saved list (offline or stale), Needs sign-in, Cannot reach, Check failed. Per model: No longer offered.

### 7.8 Live update

- Add `ModelRegistry.announceCatalogChanged(provider)`. It notifies without clearing the cache (research §8.3). `notifyCatalogChanged` clears the cache first, so it cannot serve here.
- Call it only when the new list differs from the list in use.
- Callers: every detector, the saved-list loader at start, the Copilot reply reader and the extension `listModels` path.
- The renderer already reloads on the event (`ModelSelector.tsx:234-240`). Change `SettingsView.tsx:477-495` so that an open provider page reloads for any provider, not only Gemini.

### 7.9 UI

All parts come from the mockup:

1. Settings, provider page, Models: a status strip ("Up to date · 6 models from Claude Code · checked 2 min ago"), a "Check for models" button, the new-model banner, a filter box, Show all and Hide all, rows with the id, a meta line and a New pill, and "No longer offered" rows with Remove.
2. Session picker: a search box, the New tag, a "Checking for models…" row per provider, a "Saved list" badge and a "Check now" footer.
3. Settings, All models (a new route): the auto-check toggle, a summary line ("12 sources · N models · N need attention"), "Check all now", and one table row per source with its name, method, model count, status and last check.

## 8. Order of work

Each step ships on its own, with its tests.

1. Open the Claude id check and the labels (research §2.2, rows 1 to 5). Tests first. After this step a saved `claude-code:claude-mythos-5-2` id parses and runs.
2. Shared parts: the `model-catalog` store with its `zod` check, `firstSeen`, the status type and `announceCatalogChanged`.
3. Claude detector for Agent and CLI: rows from detection, alias pins, effort levels, `default` row hidden.
4. Codex and Gemini: stop swallowing errors, add saved lists, log effort levels.
5. Claude Chat and OpenAI API lists.
6. Copilot: read the list from session replies and send the pick.
7. Extension `dynamic`: SDK type, both bridges, one accessor for the 5 direct readers, the default row, no new validator rejection.
8. Other live sources: status, saved list, event.
9. UI: Settings provider page, picker, All models page.
10. Remove any local `modelPicker` stop-gap row that now duplicates a detected model. This is a settings change on one machine, not code.

## 9. Tests

- Detector unit tests on recorded replies. Copy small fixtures from the probe data (research, appendix A).
- `ModelIdentifier`: accepts `claude-code:claude-mythos-5-2`, keeps the `-1m` rule, and still rejects ids without `claude-` for the Claude providers.
- Saved list: a bad file gives "no saved list" and no throw; a version change drops the record; a failed check keeps the list; a list older than 24 h is marked stale.
- New tag: a silent first baseline; a later new id gets New; the tag clears on a pick and after 7 days.
- Enabled list: a new id joins an explicit list; a hidden id stays hidden.
- Built-in rows: a row that the detected list does not report leaves the picker; the same row stays, marked "No longer offered", when it is the default model; with no detected list, every built-in row shows.
- Event: it fires once on a real change, not on an identical list, and it does not clear the cache.
- Copilot: replies with `configOptions`, with only `models`, and with neither. A live check needs a Copilot CLI install and sign-in. Until then, mark that step "unverified live".
- No presentation-only tests (project rule).

## 10. Libraries (Rule 1)

| Part | Library | Note |
|:--|:--|:--|
| Saved-list store | `electron-store` ^8.2.0 through `PrivateSettingsStore` | Declared (`packages/electron/package.json:95`) |
| Check on read | `zod` ^4.0.0 | Declared in `packages/electron` (`:148`). Keep the checks there; no new dependency. |
| Claude detection | `@anthropic-ai/claude-agent-sdk` | Declared |
| Claude Chat list | `@anthropic-ai/sdk` | Declared and already imported |
| OpenAI list | `openai` | Declared and already used |
| Codex | The existing `JsonRpcClient` | Repo code |
| Copilot | `@agentclientprotocol/sdk` types (declared, `packages/runtime/package.json:369`), and the existing JSON-RPC transport in `CopilotACPProtocol` for one more request | The transport is hand-written and already exists. Reason to keep it this round: a port to the SDK's `ClientSideConnection` is a separate refactor, and no Copilot CLI is installed here to check a port live. A tracker item holds the port. Reply check: the existing `recordReportedModels`, or the SDK's `zod` schema, which needs `zod` in `packages/runtime` (ask first). |
| Live update | `ModelRegistry.onCatalogChanged` and `webContents.send` | Repo code |
| Claude id format | Hand-written: one regular expression | No library checks the Anthropic id format. |
| OpenAI non-chat filter | Hand-written: a short list of name patterns | No declared library classifies OpenAI ids. A catalog would be a new dependency. |
| `agy` output | Hand-written (exists) | Plain text with no JSON mode. |
| Start-up order | Hand-written: a plain loop, one source after another | No queue library is declared, and a loop needs none. |

## 11. Left to the builder

- File names, and how to split the shared parts into modules.
- The timeout for each source, within the rule "never block".
- The OpenAI block patterns. Start from: embedding, whisper, tts, dall-e, image, moderation, audio, realtime, transcribe, search.
- The Copilot reply check: the existing hand-written check, or a request to add `zod` to `packages/runtime`.
- The exact UI wording, within the mockup.

## 12. Decision log

Owner decisions, 2026-12-20:

- New models show in the picker at once, with a New tag.
- Approach A.
- A local stop-gap row for Mythos 5.2 went into the owner's Claude Code settings the same day. It is not part of this build.
- The picker matches each tool. A built-in row that a tool does not list leaves the picker, unless the user uses it. Example: Claude Agent Sonnet 4.6.
- The owner approved this design.

Calls made by the design author. The owner can correct each one:

- Accept any `claude-` id.
- Alias rows follow the detected `resolvedModel`. Sessions on an alias move with it.
- Hide the SDK's `default` row.
- A silent first baseline. New clears on the first pick or after 7 days.
- New ids join an explicit enabled list. A hidden model stays hidden.
- Keep the vendor hide flags (today's behavior).
- A dedicated `model-catalog` store, with `zod` kept in the Electron package.
- A detected row wins over a duplicate `custom/` row.
- Start-up checks run one after another.
- The Claude check uses the same auth method and environment as a session.
- `firstSeen` survives a new CLI version or a new login.
- A model that a tool stops listing stays only while the user uses it. No check runs before a message. (The mockup text now says the same.)
- Copilot: no `session/options` this round, the existing transport, a tracker item for the port.
- Extension `dynamic`: a default row before the first session, and no new validator rejection.
- No "Add ID" button (removed from the mockup).
