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

Calls made during the build, 2026-12-20 and 2026-12-21. Each one changes or settles what a section above says. Each line gives the date, the call, the reason and the ruling that made it. The owner can correct each one.

Claude ids, labels and rows:

- 2026-12-20: The app accepts any full `claude-` id "verbatim". This means that the app does not map the id to a variant. The app still writes the id in lower case, like every other id. A `-1m` suffix works as it does for a variant: `claude-code:claude-mythos-5-2-1m` reaches the SDK and the CLI as `claude-mythos-5-2[1m]`. Why: a full id then follows the same rules as every other id. Source: Task 1 rulings (case, `-1m`).
- 2026-12-20: A full id never maps back to a moving alias (`opus`, `sonnet`, `fable` or `haiku`). Only a fixed id maps to its variant: `claude-opus-4-8` gives `opus-4-8`, and `claude-opus-5-5` stays a full id. Why: a saved fixed id must never follow an alias to the next release. Source: Task 1 ruling (moving aliases).
- 2026-12-20: One rule names each Claude model that no table lists: `claude-mythos-5-2` gives "Mythos 5.2". The rule ports the iOS `genericLabel` rule, so the phone and the desktop agree. Every Claude label uses it. Why: section 7.2 says to make a label from the id and never to fall back to "Sonnet". Source: Task 2 ruling.
- 2026-12-20: When a custom `modelPicker` row names a model that detection also reports, the picker shows the detected row only. With `replaceBuiltInOptions` on, the picker shows the custom rows only, as before. Why: otherwise the app could drop a custom row as a duplicate while the flag removes its detected row, and the model would leave the picker. This narrows section 7.2. Source: Task 7 ruling R1.
- 2026-12-21: A custom row that the user uses stays a normal row, even when detection reports the same model. The user uses a row when it is the default model or sits in an explicit enabled list. Why: the catalog counted the dropped custom id as used and added it back as a "No longer offered" row named by its raw id. The Mythos stop-gap row, set as the default model, hit this case. Source: final review I3.
- 2026-12-21: `claude-code-cli` follows the detected alias pin too, when a session starts and when the user switches the model in a running session. Why: `claude-code-cli:opus` must move to a new release as `claude-code:opus` does. Source: Task 7 ruling (concern 2).
- 2026-12-20: The saved-list key of Claude holds the binary path, the auth method and the backend (Anthropic, Bedrock, Vertex or the host of a gateway). It leaves out the Claude Code version and the login identity, which narrows section 7.3. Why: reading the version needs a process start, the identity is known only during a check, and the start-up check refreshes the list after an update. Source: Task 6 ruling R5.
- 2026-12-21: A signed-out Claude Code in login mode shows "Needs sign-in" and keeps the saved list. Why: a signed-out Claude Code answers with the alias rows only and no error, and those rows would replace the saved list. An API key or an auth token in the environment counts as signed in. Why: a probe of the bundled Claude Code showed that a key setup also reports `tokenSource: none`. Source: Task 6 ruling (concern 1) and Task 6 fix round 1, item F-1.

The core, the saved lists and when checks run:

- 2026-12-20: With "Check for new models automatically" off, a read of the models calls no vendor and asks for no cache key. A click still runs the check. Why: section 7.6 says that checks then run only on a click, and later tasks put a check inside each model lookup, which runs on every cold read. Source: Task 3 ruling R1.
- 2026-12-20: A status change has its own hook and its own event, `ai:model-source-status-changed`. It never clears the model cache. Why: a cache clear makes the menus read again, a read can start a check, and a check changes the status, so one shared event would loop. Source: Task 3 ruling R2.
- 2026-12-21: A list with no models counts as a failed check ("The tool listed no models"). The list in use stays, the app saves nothing, and the New baselines stay as they were. Why: a CLI before sign-in can answer with nothing, and the next real list would then mark every model New and add every model to the explicit enabled list of the user. Source: Task 3 fix round 1, item F-2.
- 2026-12-21: The core ends a run after 60 seconds, which is longer than the limit of any source. The limits of the sources are: Claude 20 s, Codex 15 s, Cursor 15 s, `agy` 10 s, Grok 10 s, Claude Chat and OpenAI 10 s a request with no retry, extension agents 10 s, LM Studio 5 s and OpenAI-compatible 5 s. This settles section 11. Why: one stuck source must not hold its provider or the queue of background checks. Source: Task 3 fix round 1 (item F-3), Task 6 ruling R2, Task 10 ruling R1, Task 12 ruling R2 and Task 13 ruling R4.
- 2026-12-20: The saved-list store clears a file that it cannot read (`clearInvalidConfig`). A bad read can also drop the saved lists and the New baselines of other providers, and the next check rebuilds them. Why: the file holds only copies that a check rebuilds, and without the option one bad file would block every later save. Source: Task 4 ruling.
- 2026-12-21: The saved-list keys of the other sources hold no secret. Codex: the binary path, and "api-key" or "login". Gemini: the `agy` path. Claude Chat and OpenAI: "api" and the base URL. No key holds an API key, a value made from one, the CLI version or the account. This narrows section 7.3. Why: no value made from a secret goes into a file. Source: Task 9 ruling R3 and Task 10 ruling R5.
- 2026-12-21: A watched setting starts a check only when its value really changed. Why: the settings hook fires on every write, and each Claude check starts a Claude process. Source: Task 8 ruling R2.
- 2026-12-21: A sign-in of any agent checks the provider with the same id, and a Claude sign-in checks both Claude sources. Why: section 7.6 says that a login change starts a check for that source, and the first build mapped only Claude. Source: Task 8 fix round 1, item F-6.
- 2026-12-21: A setting or sign-in change that arrives while a check of that source runs gets one more check after the run. Why: the running check may have read the old value. Example: the user picks API-key mode and pastes the key seconds later. Source: Task 8 fix round 1, item F-1.
- 2026-12-21: The second check tests the automatic-check setting again. A user who turns the setting off while the first check runs gets no second check. Source: Task 8 fix round 2, item F-8.
- 2026-12-21: The lookups before a message never wait for a model check. The lookups for the context window and the Codex fast flag read the registry cache, then the saved list, then the built-in sizes or the defaults, and start no check of their own. A read of the Claude Agent family or of an active extension agent can still ask for the 1-hour background check, which nothing waits for. A versionless model id still gets a fresh list before the run (`resolveModelForRun.ts`), as before this work; for Claude Chat and OpenAI that wait can now last up to their limit of 10 seconds a request. The extension chat lookup still reads every chat provider, the ones that are off too, because a model id that works today must keep working. Why: with an empty registry cache, the lookup ran the check of the provider inline, and the message waited until the check ended. Source: final review I1; the fix round first skipped providers that are off, and the controller restored the old read because that skip was a new restriction.
- 2026-12-21: The start-up pass checks each enabled provider once, one after another. It skips a provider that a menu load already checked in this run. Why: a cold read of the registry can check a provider before the pass reaches it. Source: Task 8 ruling R8.
- 2026-12-21: A settings save does not use the click path (`ai:clearModelCache`). Its model read is an ordinary read, so the automatic-check setting still applies. "Test connection" uses the click path for its own provider only. Why: the click path ignores the automatic-check setting, and a save would wait for a pass over every provider. Source: Task 8 ruling R9.
- 2026-12-21: A model check reads the global API key and no project. A project key that replaces the global key for a session does not change what a check lists. Why: a check is about the install, and no project is known at check time. This is a known limit. Source: Task 8 fix round 1 (the note on a per-project Claude Code key).

Enabled lists and models that a tool no longer offers:

- 2026-12-21: A new id joins an explicit enabled list through one rule for every provider, Claude included (`joinNewModels`). An empty list means "all enabled" and stays empty. Section 7.5 says to reuse the Claude hook `reconcileClaudeCodeModels`. The build does not call it for new ids, and the start-up reconcile in `AIService.ts` stays as it was. Why: the Claude hook turns an empty list into an explicit list, which would switch "all enabled" off, and `firstSeen` already stops a removed id from coming back. Source: Task 5 ruling R1.
- 2026-12-21: A default model counts as "used" only when the enabled list and the hidden list of its provider let it through. A default that the user switched off does not come back as a "No longer offered" row. Why: that row would be false. Source: Task 5 ruling R9.
- 2026-12-21: A default model that is a versionless family id (a "Latest" row) does not show as "No longer offered" in `ai:getAllModels` while the offered rows hold a model of that family. Why: that result holds no "Latest" rows, so the default would look missing. Source: Task 5 ruling R10.
- 2026-12-21: A "No longer offered" row that the catalog adds stays out of the flat model lists. The git panel, the action buttons, Blitz and Super Loop keep every row that they read, `unavailable` rows included, as they did before this work. Why: dropping those rows was a new restriction that nobody asked for (`.claude/rules/no-unrequested-restrictions.md`). For most providers, `unavailable` means only that the tool no longer lists the model, and a turn on it can still work. Source: Task 5 rulings R11 and R12, changed by final review I2.
- 2026-12-21: A saved list with no models counts as a bad record, so the provider shows its built-in list. Why: a hand-edited file with an empty list would leave the Claude picker with no rows until a check runs. Source: final review M3.

Providers:

- 2026-12-21: An API list that answers 401 or 403 shows "Needs sign-in" ("The API key was rejected"). A connection error shows "Cannot reach". Any other error shows "Check failed" with its message. Source: Task 10 ruling R2.
- 2026-12-21: The OpenAI list leaves out non-chat models by whole-word match: embedding, whisper, tts, dall-e, image, moderation, audio, realtime, transcribe, search, sora, davinci, babbage and instruct. A model such as `o4-mini-deep-research` stays. This settles section 11. Why: a plain substring match would drop "research" for the word "search". Source: Task 10 ruling R4.
- 2026-12-21: "Test connection" for OpenAI checks the typed key straight against the API and leaves the catalog and the status alone. "Test connection" for OpenAI-compatible endpoints reads the raw answers of the endpoints, never the saved list. Why: a key that the user has not saved must not change the status, and a test must fail when every endpoint is down. Source: Task 10 ruling R9 and Task 13 ruling R6.
- 2026-12-21: Each source returns its rows in a fixed order. A source with no order of its own sorts by id: Grok, Cursor, LM Studio, OpenAI-compatible, OpenCode and extension agents. OpenAI lists the newest model first, then sorts by id. Why: the core compares two lists in order. The same models in another order would count as a change, and each change makes the menus and an open Settings page read again. Source: Task 12 and Task 13 rulings (stable order), Task 13 fix round 1.
- 2026-12-21: OpenCode keeps its own saved list and refresh rules. The shared catalog records its list for the status and the New tag only, and a model that OpenCode marks unavailable is never New. The "Discover models" button on the OpenCode page goes through the existing refresh handler of OpenCode (`opencode-model-catalog:refresh`). A check from `ai:clearModelCache` cannot force that refresh. Why: the refresh needs a project, and only a window knows the project. Source: Task 13 rulings R1 and R3.
- 2026-12-21: When a read serves a stale saved OpenCode list, the status says why: "OpenCode's setup changed since the list was saved" or "The saved list is older than 24 hours". Each text ends with "It refreshes when OpenCode runs." The status changes only when the text is new, so a read does not send an event every time. Source: Task 13 ruling R2.
- 2026-12-21: When one OpenAI-compatible endpoint is down and another answers, the rows of the down endpoint stay from the saved list, if the saved list has the same key. The status names the failed endpoint and its cause, and a kept row never gets a New tag. Why: an offline endpoint must not make its models look removed. Source: Task 13 fix round 1, item F-2.
- 2026-12-21: A signed-out CLI that exits 0 and prints a sign-in text in place of a list shows "Needs sign-in", not "The tool listed no models". This follows the repository fixture for `grok models`, and it covers Grok and Cursor. Nobody has checked it on a real signed-out CLI. Source: Task 13 fix round 1, item F-3.
- 2026-12-21: A status text never shows the login or the query of an endpoint URL. Why: a root with a query that holds a key would otherwise reach the status text in Settings. Source: Task 13 fix round 1, item F-1.
- 2026-12-21: The Gemini source (`agy`) names a failure in one place. A timeout gives "Check failed" with "agy did not answer within 10 seconds". A signed-out `agy` gives "Needs sign-in" ("Sign in to Antigravity to see its models"). A missing `agy` gives "Check failed" with "The agy command was not found". A login probe that times out reads as signed out, which is a known limit. Why: the probe has no failure state, and two other callers use it. Source: Task 9 rulings R1, R2 and R7.
- 2026-12-21: Copilot keeps `notifyCatalogChanged` (clear the cache, then announce) when a session reports a changed list. Section 7.8 names `announceCatalogChanged` for the Copilot reply reader, and this call replaces it. Why: the registry holds the old rows in its cache, and an announce alone would leave them in the menu. Source: Task 11 ruling R1.
- 2026-12-21: A Copilot pick that the reply does not list, or a pick request that fails, never fails the turn. The session runs on the default of the agent, and a warning names the value. The pick also reaches a resumed session and a session that is already loaded. Source: Task 11 rulings R2 and R3.
- 2026-12-21: A Copilot model pick waits at most 10 seconds. After that, the session goes on with Copilot's model, and the log names the timeout. "Copilot (default)" sends the model that the session ran when Copilot first reported its list, so a session that the user switched comes back to it. Why: a Copilot that never answers the pick held the start of the session, and a default pick that sent nothing left a switched session on the old model. Source: final review M1 and M2.
- 2026-12-21: A missing Codex tool shows "Check failed" with "Nimbalyst cannot find the Codex tool". The raw error goes to the log. Why: the raw text named an internal class and an install command. Source: final review M12.

Extension agents:

- 2026-12-21: A model check of an extension agent asks a copy of the module that runs now. It tries the workspace of the last start, then the workspace of the focused window, then the first running copy. With no copy running, the check fails with "The extension is not running" and sends no request. A check never starts a module and never raises the consent prompt. Why: the host stops a copy when its project closes, so the stored start can be gone, and the focused window can show another project. Source: Task 12 fix round 2, item F-6.
- 2026-12-21: The app drops a model row with an empty id (`''` or `<provider id>:`). One row stays for each picker id, and the choice does not depend on the order of the reply. If no row stays, the check fails. Why: duplicate ids break the picker, and an id such as `acme-agent:` routes to the Claude provider. Source: Task 12 fix round 1, item F-1.
- 2026-12-21: An extension agent gets one background check each time it becomes active, through the one-at-a-time queue. That check covers launch, because no extension agent is active when the start-up pass runs. A click on "Check now" or "Check all now" also reaches every active extension agent that has a model source. A read of its models starts a background check when the last attempt is more than 1 hour old, as section 7.6 asks. Source: Task 12 rulings R3 and R6, Task 12 fix round 1 (the note on R6), and final review M11.

Settings pages and the session picker:

- 2026-12-21: Only the Claude Agent, Claude Code CLI, Codex and Gemini provider pages show the status line. Every other provider shows its status on the All models page. Source: Task 14 ruling R1.
- 2026-12-21: "Remove" on a "No longer offered" row that is the stored default model also clears the default. The app then acts as if the user never picked one. Why: writing `claude-code:opus` would move a user of Codex or Gemini only to an agent that may not be installed or signed in. Source: Task 14 ruling R10.
- 2026-12-21: "Remove" drops the row at once and reads nothing from main. Why: a read through `ai:getAllModels` clears every cache and asks each tool again, all for one click. Source: Task 14 ruling R12.
- 2026-12-21: A page reload reads through the caches (`ai:getAllModels` with `{ fresh: false }`) and clears nothing. Opening the page and saving a setting keep the full clear, because a changed OpenAI-compatible endpoint list needs it. Why: section 7.6 lists when checks run, and a page reload is not on that list. Source: Task 14 ruling R13.
- 2026-12-21: "Remove" on the last id of an explicit enabled list saves an empty list, and an empty list shows every model of that provider. Why: the owner chose to show detected models right away, and the other way leaves the provider with no model in the picker. Source: Task 14 ruling R14.
- 2026-12-21: A "No longer offered" row stays selectable in the session picker, with its tag, and a pick adds no block. For OpenCode, an unavailable row shows the text that OpenCode already uses, "provider not connected", instead. Why: the user keeps a model that they chose, and the tag says that the tool no longer lists it. Source: Task 15 ruling R1.
- 2026-12-21: The "Saved list" badge shows in the session picker only when the status is Needs sign-in, Cannot reach or Check failed, and the saved list is in use. Its tooltip names the cause and the date when the list was last confirmed. Source: Task 15 ruling R3.
- 2026-12-21: The All models page builds its rows from the providers that are on and the extension agents that the picker lists, not from the statuses. A status only describes a row that exists. Why: the core keeps a source and its saved list until a restart, so a provider that the user turned off, or an extension agent that the user removed, could still show. Source: Task 16 ruling R4.
- 2026-12-21: Copilot has no check button on the All models page, because it has no check of its own. An extension agent that has no model source shows the manifest list and has no check button either. Source: Task 16 rulings R2 and R4.
- 2026-12-21: An extension agent that is not active has no check button on the All models page, and "Check all now" marks only the rows that have a button. Why: a check of an agent that does not run fails with "The extension is not running". The page reads the agent state from the existing `agent-providers:list` result, so main needs no new field. Source: Task 16 fix round 1, item F-1.
