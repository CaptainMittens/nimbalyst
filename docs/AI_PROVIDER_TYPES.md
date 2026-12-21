# AI Provider Types

Nimbalyst currently supports two provider categories:

- **Agent providers**: long-running coding agents with MCP, direct file/tool access, multi-file workflows, and resumable provider sessions.
- **Chat providers**: direct model/API integrations that work by attaching document context to prompts instead of giving the model a live tool surface.

The code-level source of truth for provider IDs lives in `packages/runtime/src/ai/server/types.ts` (`AI_PROVIDER_TYPES` and `isAgentProvider()`).

## Current Provider Inventory

### Agent providers

These providers currently register through `packages/runtime/src/ai/server/ProviderFactory.ts` and are treated as agents by `isAgentProvider()`.

| Provider ID | UI label / availability | Transport style | Auth model | Model discovery | Notes |
| --- | --- | --- | --- | --- | --- |
| `claude-code` | **Claude Agent**. Enabled by default in settings. | Anthropic SDK integration in `ClaudeCodeProvider.ts` using `@anthropic-ai/claude-agent-sdk`. | Claude CLI / account login, with optional stored provider key. | The models that Claude Code reports. A check asks for them with no prompt, so it spends no tokens. Until a check works, the list holds the built-in Claude variants. Custom models from Claude settings `modelPicker` join the list (see [Model detection](#model-detection) and [Custom Claude models](#custom-claude-models)). | Historical provider ID is still `claude-code` even though the UI now says "Claude Agent". Agent-verified workspaces transparently use the SDK's `permissionMode: 'auto'` classifier, which approves safe operations silently and escalates destructive or uncertain ones (issue #371). |
| `openai-codex` | **OpenAI Codex**. First-class settings panel. | Codex app-server over stdio via `CodexAppServerProtocol`. | Codex CLI login by default; optional OpenAI API key override. | Dynamic discovery from Codex/OpenAI. | Main Codex transport. Agent-verified workspaces use Codex's `workspace-write` sandbox with `on-request` approvals and the native automatic reviewer. The old `@openai/codex-sdk`/`CodexSDKProtocol` path is retained only as an explicit `openaiCodex.transport = 'sdk'` escape hatch and for historical transcript parsing. |
| `openai-codex-acp` | **OpenAI Codex (ACP)**. Deprecated: it cannot be turned on, is not listed in any model picker, and every path that creates a session maps it to `openai-codex` (`packages/runtime/src/ai/retiredProviders.ts`). Sessions already stored with it keep running. To be deleted in a later release. | ACP over stdio via `CodexACPProtocol`. | Same auth story as Codex; optional API key. | Reuses Codex model catalog. | Deprecated peer provider with native file-edit hooks. Do not add features to it. |
| `opencode` | **OpenCode**. Alpha settings panel. | OpenCode local server + SDK (`OpenCodeSDKProtocol`) over HTTP/SSE. | OpenCode's own config/auth model. | Preset model list plus user-configured providers/models from `opencode.json`. | Best fit when we want an open-source multi-model agent surface. |
| `copilot-cli` | **GitHub Copilot**. Alpha settings panel. | ACP over stdio via `copilot --acp --stdio` and `CopilotACPProtocol`. | Existing Copilot CLI login. | The default row (`copilot-cli:default`), then the models that Copilot reports when a session starts (see [Model detection](#model-detection)). | No separate API key flow; relies on CLI auth. |
| `grok-build` | **Grok Build**. Alpha settings panel. | ACP over stdio via `grok agent stdio` and `GrokACPProtocol`. | `grok login` only. | Discovered from `grok models`. When that command prints a sign-in message and no models, the status reads "Needs sign-in" (see [Model detection](#model-detection)). | Grok's ACP updates keep the `rawInput`/`rawOutput` and `{type:'diff', path, oldText, newText}` blocks the old `grok -p` surface carried, and add a live permission round-trip, MCP servers delivered inline through `session/new` (nothing is written to `~/.grok/`), and Grok's native `_x.ai/ask_user_question`. The user's model is applied with `session/set_model` — the `-m` spawn flag is reset at `session/new`. Token counts arrive in `response._meta`, not standard `usage`; grok stays `contextReporting: 'token-counts'`. File-change fidelity is `'tool-args'` — Grok has no delete or move tool, so removals go through `run_terminal_command` and the watcher must stay on. |
| `cursor-agent` | **Cursor Agent**. Alpha settings panel. | Headless NDJSON per turn: `cursor-agent --resume <chatId> -p … --output-format stream-json` via `CursorAgentProtocol`. | `cursor-agent login` only. | Discovered from `cursor-agent --list-models` (reflects the account's entitlements). | The only built-in provider besides Codex app-server with `'structured'` file-change fidelity: `editToolCall` results carry `beforeFullFileContent`/`afterFullFileContent` plus a unified diff, and `deleteToolCall` reports removals with `prevContent`. Headless `--print` grants write and shell for the whole turn with no per-tool approval to intercept, so the turn is gated up front on workspace trust. |
| `antigravity-gemini-agent` | **Gemini**, on Google’s Antigravity CLI. | `agy acp --process-per-session`. A saved model id without `agy/` (the removed desktop language-server catalog) runs on the matching `agy/` family and effort. Without `agy`, turns return an install-required error. | `agy login`; status from `agy login --status`. | `agy models`; quota from `agy usage --json`. | Turns support attachments, workspace approval prompts, on-demand discovery of enabled built-in and extension MCP tools and persisted ACP conversation IDs. Coordinator and read- or write-scoped sessions run in agy's asking mode, and the permission handler refuses edits and commands outside the scope. |

### Gemini model and effort selection

Antigravity CLI model families appear once in the model picker. Their discovered effort variants populate the existing separate effort control, which offers only the levels reported for that family. Standalone model IDs remain separate choices. The selected model and effort are delivered through ACP's model and thinking-level configuration; saved combined model/effort IDs remain compatible.

### Gemini commands and workflows

Both Gemini transports use the shared slash picker for explicit workspace and extension commands and skills. Nimbalyst resolves those invocations from `AgentWorkflowService` and supplies the workflow instructions and user arguments to the provider. The original invocation remains in the transcript. Expanded workflows include their source file and directory for resolving supporting files; this does not install implicit skills or write `.agents/skills.json`.

Native Antigravity CLI commands come from ACP `available_commands_update` notifications for the running session, including updates received during session creation and resume. When Antigravity advertises system-prompt append support, instructions are delivered through its metadata extension so the user prompt can retain a leading slash. Other ACP agents retain their existing prompt framing. This does not enable the Compact action.

### Versionless model selections

Use a provider-qualified model ID with the version omitted to follow a family. For example, `openai-codex:gpt-astra` can select `openai-codex:gpt-6.3-astra`, `openai-codex:gpt-sol` follows a separate family, and `opencode:anthropic/claude-sonnet` stays within the same OpenCode namespace. The shared picker labels these choices **Latest** and shows the current match. The same IDs work in action prompts, action buttons, defaults and automations. Keep the version in the ID to pin it.

The catalog groups IDs by removing a hyphen-separated numeric version in the final path component. It compares version components numerically, preserves variants such as `-mini`, and skips hidden, unavailable and deprecated candidates. Exact provider IDs take precedence, including native Claude Agent variants. An action button fixes the reviewed version when it shows the confirmation. Each automation run resolves its saved family when starting a session. A session with a versionless selection resolves it for each turn.

### Custom Claude models

`claude-code` and `claude-code-cli` list the models that Claude Code reports once a check has worked (see [Model detection](#model-detection)). Until then they list built-in variants (`opus`, `sonnet`, ...) that resolve to pinned Anthropic model ids. Both lists add any models the user defines under `modelPicker.options` in Claude's own settings. Logic lives in `packages/runtime/src/ai/claudeCustomModels.ts`.

- **Id format:** `claude-code:custom/<model>` (and `claude-code-cli:custom/<model>`). `<model>` keeps its case and is sent to the SDK `model` option or `claude --model` verbatim: no pinning, no `-1m`/`[1m]` handling. The `custom/` namespace means a router model named `opus` never collides with the built-in. Any full `claude-` id is accepted verbatim (`claude-code:claude-mythos-5-2`), so a saved id parses before detection has listed it. "Verbatim" means that the id is not mapped to a variant. `ModelIdentifier` still writes it in lower case. A fixed id such as `claude-opus-4-8` maps to its variant `opus-4-8`. An id that an alias points at today, such as `claude-opus-5-5`, never maps back to the alias. A `-1m` suffix works as it does for a variant and reaches the SDK as `[1m]`. A name that is neither a built-in variant nor a full `claude-` id still throws `Invalid Claude Code variant` (`packages/runtime/src/ai/server/ModelIdentifier.ts`, `isFullClaudeModelId` and `claudeVariantForFullId` in `packages/runtime/src/ai/modelConstants.ts`).
- **Discovery:** main injects `ClaudeSettingsManager.getModelPicker` via `setClaudeModelPickerSource`. It reads user, project, and local settings; the highest-precedence file that defines `modelPicker` wins wholesale. `replaceBuiltInOptions: true` hides built-ins only when at least one custom option exists. `ModelRegistry` does not cache Claude catalogs, so settings edits appear on the next fetch; scope is per workspace.
- **Detected rows:** when Claude Code reports a model that a custom option also names, the picker shows the detected row only. Two cases keep the custom row. First, the user uses the custom row: it is the default model or sits in an explicit enabled list. That row stays a normal row, so it never shows as "No longer offered". Second, `replaceBuiltInOptions: true` keeps the custom rows and drops the detected rows, so no model leaves the picker. A custom option that the picker drops stays registered, so a saved session on the `custom/` id keeps its capabilities (`withClaudeCustomModels` and its `detectedModels` and `getUsedModelIds` arguments; `getUsedModelIds` in `packages/runtime/src/ai/server/modelCatalog/detectedModelCatalog.ts`).
- **Capabilities:** `behavesAs` (a full Anthropic id) maps to a built-in variant for context window, effort, and thinking-toggle support (`behavesAsVariantForModelId`). Without it: 200k seed, no effort control, thinking left at the SDK default. The renderer registers options from the fetched catalog (`registerClaudeCustomModelsFromCatalog`) so labels and capability checks work there too.
- **CLI routing:** the observation proxy sits on the CLI's `ANTHROPIC_BASE_URL`. Its upstream is the explicit Nimbalyst setting, else a loopback `ANTHROPIC_BASE_URL` from Claude settings `env`, else Anthropic (`claudeCliObservation/proxyUpstream.ts`). Non-loopback URLs are never followed: the traffic carries the subscription OAuth token.
- **Known gaps:** iOS `ModelLabel.swift` shows a heuristic label for custom ids; the default model stays `claude-code:opus` even when built-ins are hidden.

User-facing setup: [support/custom-claude-models.md](../support/custom-claude-models.md).

### Model detection

Each provider asks its own tool or API which models it offers. A new model then reaches the picker with no code change. The shared core is `packages/runtime/src/ai/server/modelCatalog/detectedModelCatalog.ts`. A provider calls `runDetection` from its model lookup, or it registers a source with `registerDetectionSource`. A source has a provider id, a `getCacheKey` function and a `detect` function (`modelCatalog/types.ts`). The core keeps the saved list, the status and the New tag of each provider. A check sends no prompt and spends no tokens.

**Where each list comes from.** Runtime paths in the last column start at `packages/runtime/src/ai/server/`.

| Provider ID | Source of the list | Limit | Code |
| --- | --- | --- | --- |
| `claude-code`, `claude-code-cli` | A Claude Code start with no prompt. The check reads `supportedModels()` from the Agent SDK. | 20 s | `providers/claudeCode/claudeModelDetector.ts`; `packages/electron/src/main/services/ai/claudeDetectionSources.ts` |
| `claude` | `models.list()` of the Anthropic API. | 10 s a request, no retry | `providers/ClaudeProvider.ts` |
| `openai` | `models.list()` of the OpenAI API. Models that cannot chat stay out: embeddings, speech, images, moderation, search and similar. | 10 s a request, no retry | `providers/OpenAIProvider.ts` |
| `openai-codex` | `model/list` of the Codex app-server. | 15 s | `protocols/codexAppServer/modelCatalog.ts`; `providers/OpenAICodexProvider.ts` |
| `antigravity-gemini-agent` | `agy models`. | 10 s | `providers/geminiAntigravity/agyModels.ts`; `providers/GeminiCodingAgentProvider.ts` |
| `grok-build` | `grok models`. | 10 s | `providers/GrokBuildProvider.ts` |
| `cursor-agent` | `cursor-agent --list-models`. | 15 s | `providers/CursorAgentProvider.ts` |
| `lmstudio` | `/v1/models` of the local LM Studio server. | 5 s | `providers/LMStudioProvider.ts` |
| `openai-compatible` | `/models` of each configured endpoint. | 5 s | `providers/OpenAICompatibleProvider.ts` |
| `opencode` | `provider.list` of the OpenCode server, for the project. OpenCode keeps its own saved list. The core records the result for the status and the New tag. | n/a | `providers/openCode/OpenCodeModelCatalog.ts` |
| `copilot-cli` | The reply of each `session/new` and `session/load`. Copilot has no check of its own. | n/a | `providers/CopilotCLIProvider.ts`; `protocols/CopilotACPProtocol.ts` |
| Extension agents with `modelDiscovery: 'dynamic'` | The `listModels` method of the extension's backend module (see [EXTENSION_ARCHITECTURE.md](./EXTENSION_ARCHITECTURE.md)). | 10 s | `packages/electron/src/main/extensions/agentProviderModels.ts`; `packages/electron/src/main/extensions/extensionAgentBridge.ts` |

The core ends any run that lasts more than 60 seconds (`RUN_TIMEOUT_MS`). One stuck source then cannot hold its provider or the queue of background checks. Two callers for one provider share one run.

**Claude rows.** The Claude check starts Claude Code with the binary, the auth method and the environment that a session uses. It loads no settings files and no MCP servers, and it runs in an empty temporary folder. An alias row (`opus`, `sonnet`, `haiku`, `fable`) runs on the model that Claude Code says the alias points at now (`resolvedModel`). The SDK `default` row stays out, because Nimbalyst has its own default-model setting. The `opus` and `fable` rows also get a `-1m` row. The name of a model comes from the first source that has one: the `modelPicker` label of a custom model, the name that Claude Code reports, the built-in variant tables, then a label made from the id (`claude-mythos-5-2` gives "Mythos 5.2"). Files: `providers/claudeCode/claudeDetectedRows.ts`, `providers/ClaudeCodeProvider.ts` (`getModels`), `modelLabels.ts` in `packages/runtime/src/ai/`.

**The saved list.** The last good list of each provider stays on disk, in the `model-catalog` store (`model-catalog.json`). `packages/electron/src/main/services/ai/modelCatalogStore.ts` writes it through `PrivateSettingsStore`. A record holds `{ version, provider, cacheKey, refreshedAt, models }`. `zod` checks each record when the app reads it, and a record that fails the check counts as "no saved list". The store clears a file that it cannot read, and the next checks rebuild the lists.

- The app shows the saved lists at start, before any check runs. A list older than 24 hours still shows, and its status carries `stale: true` (`SAVED_LIST_STALE_MS`).
- A check saves a list only after it fully succeeds. A list with no models counts as a failed check ("The tool listed no models"). A failed check keeps the list in use and changes only the status.
- The cache key says which install and login made the list. For Claude it holds the binary path, the auth method and the backend (Anthropic, Bedrock, Vertex or the host of a gateway). It never holds the key, the Claude Code version or the account name. After a check runs under another key, the old saved list no longer shows, and a failed check leaves the built-in list in use.
- A provider with no detected list, fresh or saved, shows its built-in list. When a detected list exists, a built-in row that the tool does not report leaves the picker, unless the user uses it (see the next paragraph).
- Each source returns its rows in a fixed order, so the same models in another order do not count as a change. A source that has no order of its own to keep sorts by row id with `inRowIdOrder` (`modelCatalog/recordOrder.ts`): LM Studio, OpenAI-compatible endpoints, Grok, Cursor, OpenCode and extension agents. OpenAI lists the newest model first, then sorts by id.

**The New tag, and models that a tool no longer offers.**

- The first good check of a provider records every id without a tag, so no New tag appears on the first run. A later check that finds an id that the provider never listed marks it New. The row shows in the picker at once (`modelCatalog/firstSeen.ts`). A separate record per provider holds these dates, so a new login or a new CLI version keeps the tags.
- The tag clears when the user picks the model (`ai:markModelPicked`, which the picker calls only for a row with the tag) or 7 days after the model first appeared (`NEW_TAG_MS`). "Got it" on the new-models banner hides the banner in memory only. The tag stays.
- A new id joins the user's enabled list only when that list is explicit. An empty list means "all enabled" and stays empty. A hidden model stays hidden (`packages/electron/src/main/services/ai/modelCatalogSettings.ts`, `joinNewModels`).
- A model that the user uses stays in the list when its tool stops listing it. The row carries `unavailable: true`, and the picker and Settings show "No longer offered". The user "uses" a model when it is the default model or sits in an explicit enabled list, and it is not hidden (`getRetainedModelIds`). For OpenCode, `unavailable` means that the provider is not connected, and the picker shows that text instead.
- "Remove" on a "No longer offered" row takes the id out of the enabled list. It clears the stored default model when the row is that default. It drops the row at once and reads nothing from main. Removing the last id leaves an empty list, and an empty list shows every model of that provider.
- The "No longer offered" rows that the catalog adds appear in the `grouped` result only. The flat `models` list of each handler holds offered rows, because its readers treat each row as a real model.
- The git panel, the action buttons, Blitz and Super Loop keep every row that they read, `unavailable` rows included, as they did before model detection. For most providers, `unavailable` means only that the tool no longer lists the model, and a turn on it can still work.

**When checks run.** The setting `ai.autoCheckModels` ("Check for new models automatically") turns the automatic checks on or off. It is on by default (`packages/electron/src/shared/settings/keys.ts`). With it off, the automatic checks stop: no start-up pass, no check from a read, and no check after a sign-in or a setting change. A read returns the saved list, or the built-in list when none exists. A click on a check button runs a check even when the setting is off. OpenCode keeps its own refresh rules (`providers/openCode/OpenCodeModelCatalog.ts`): a read refreshes its list from an OpenCode server that already runs, and the channel `opencode-model-catalog:refresh` may start that server.

- **At start-up.** After the first windows have painted, one pass checks each enabled provider, one after another. It skips a provider that a menu load already checked in this run. Files: `runStartupChecks` in `packages/electron/src/main/services/ai/modelChecks.ts`, started from `packages/electron/src/main/index.ts`.
- **On a read of the models.** A provider whose `getModels` calls `runDetection` runs its check when the registry has no cached list. The cache then serves that list for 60 minutes. After that, a read serves the old list and refreshes it in the background (`ModelRegistry.ts`). A Claude provider has no registry cache. Its read starts a background check when its last attempt is more than 1 hour old (`requestBackgroundCheck`). An active extension agent with a model source does the same (`getAgentProviderModels` in `packages/electron/src/main/extensions/agentProviderModels.ts`). A read does not wait for a background check.
- **Not before a message.** The lookups that run before a message (the context window and the Codex fast flag) never wait for a check, and they start no check of their own. They read the registry cache, then the saved list, then the built-in sizes or the defaults (`readKnownProviderModels` in `packages/electron/src/main/services/ai/enabledModelCatalog.ts`, and `ModelRegistry.getKnownModels`). The Claude Agent family reads its provider as before: its `getModels` never waits, and it can ask for the 1-hour background check. A read of an active extension agent can ask for the same background check. Nothing waits for that check. The model lookup of an extension chat reads the same way, and it still reads the providers that are off.
- **One wait stays.** A versionless model id (one that follows a family) gets a fresh list before the run, so the run can use the newest version (`resolveModelForRun.ts`, `awaitRefresh`). This wait is older than model detection. Claude Chat and OpenAI now list their models from the API, so with an empty or old cache this wait can last up to their limit of 10 seconds a request.
- **On a click.** "Check for models" on a provider page, "Check now" in the session picker and "Check all now" on the All models page call `ai:clearModelCache`. The call clears the registry cache, then checks the named provider or every enabled provider.
- **After a sign-in or a setting change.** An agent sign-in checks the provider with the same id, and a Claude sign-in checks both Claude sources. A real change of the Claude path, the Claude auth method, or the key of Claude Code, Claude Chat or OpenAI checks the source that reads it. A write that leaves the value as it was starts no check. A change that arrives while a check of that source runs gets one more check after it.
- **When an extension agent becomes active.** Its model source starts one background check through the same one-at-a-time queue (`agentProviderModels.ts`).
- **Copilot** runs no check. Its list updates each time a session starts. A model pick in a Copilot session waits at most 10 seconds. After that, the session goes on with Copilot's model, and the log names the timeout. "Copilot (default)" sends the model that the session ran when Copilot first reported its list, so a session that the user switched comes back to it (`protocols/CopilotACPProtocol.ts`).

**Status.** Each source has one status (`ModelSourceStatus` in `modelCatalog/types.ts`). A check that runs now also sets `checking: true`, and the page shows "Asking the tool for its models…".

| State | When | Text on a provider page |
| --- | --- | --- |
| `up-to-date` | The last check worked, and no model is new. | "Up to date", the model count, the time of the check |
| `new-models` | The last check worked, and a model carries the New tag. | "New models found", the model count, the time of the check |
| `saved-list` | The saved list is in use, and no check has ended in this run. | "Saved list", the model count, the time of the last confirmation |
| `built-in` | No detected list exists. | "Built-in list" |
| `needs-sign-in` | The tool needs a login, or the API rejects the key. | "Sign in to see your models" |
| `cannot-reach` | The tool or the API did not answer. | "Could not reach" the tool, with the cause |
| `check-failed` | Any other failure, including an empty list. | "The check failed", with the cause |

With the last three states, the list in use is the saved list when one exists, and the built-in list when none exists. A known cause uses plain words, and the raw error goes to the log. For example, a missing Codex tool shows "Nimbalyst cannot find the Codex tool". Any other error shows its own message.

**Where the status shows.**

- **Provider page in Settings** (Claude Agent, Claude Code CLI, OpenAI Codex and Gemini): a status line with a "Check for models" button, a banner for new models ("Hide it" and "Got it"), the New tag, and the "No longer offered" tag with a "Remove" button. Files: `packages/electron/src/renderer/components/GlobalSettings/panels/ModelSourceStatusStrip.tsx` and `AvailableModelsSection.tsx`.
- **Session picker**: the New tag, the "No longer offered" tag, a "Checking for models…" row for a provider that has no rows yet, a "Saved list" badge, and a "Check now" button in the footer. The badge shows only when the last check failed and the saved list is in use. Its tooltip names the cause and the date of the list. File: `packages/electron/src/renderer/components/UnifiedAI/ModelSelector.tsx`.
- **All models page in Settings**: the "Check for new models automatically" toggle, a summary line (the number of sources, the models found and the sources that need attention), a "Check all now" button, and a table with one row for each provider that is on and each extension agent that the picker lists. A row shows how the app asks for the list, the model count, the time of the last check, the status and a check button. Copilot, an extension agent that has no model source, and an extension agent that is not active have no check button. "Check all now" marks only the rows that have a button. A click on the provider name opens that provider's page. The page reads the model counts with `ai:getAllModels` and `{ fresh: false }`, so a read clears no cache and does not check every provider again. File: `packages/electron/src/renderer/components/GlobalSettings/panels/AllModelsPanel.tsx`.

**IPC channels and events.** The handlers live in `packages/electron/src/main/services/ai/ipc/registerModelHandlers.ts`.

- `ai:getModels`: the enabled models for the pickers. The `grouped` result passes through the catalog, which adds the New tag and the "No longer offered" rows.
- `ai:getAllModels`: every model, for the configuration pages. It takes an optional `{ fresh }`. With no argument or `fresh: true`, it clears every registry cache first, so each enabled provider reads again. Opening Settings and saving a setting read this way. With `fresh: false`, it clears nothing and reads through the caches. A page that reloads after a catalog change or a check click uses `fresh: false`.
- `ai:clearModelCache`: takes an optional `{ provider }`. It clears the registry cache, runs an explicit check, and returns the status of every source. It ignores `ai.autoCheckModels`.
- `ai:markModelPicked`: clears the New tag of one model, then announces the change.
- `ai:getModelSourceStatuses`: returns the status of every source.
- Events from main to every window (`packages/electron/src/main/services/ai/modelMenuDiscovery.ts`): `ai:model-catalog-changed` says that a provider's list changed, and the open menus read again. `ai:model-source-status-changed` says that a status changed. It never clears the model cache, because a clear makes the menus read again, a read can start a check, and a check changes the status.

**API keys.** A model check reads the global API key, not a project key. A check has no project, because it is about this install. A project key that replaces the global key for a session does not change what a check lists. Files: `getModelChecksDeps` and the Claude source setup in `packages/electron/src/main/services/ai/AIService.ts`, `modelChecks.ts`.

**For a new provider.**

- Call `runDetection` from the provider's model lookup, and return rows in a fixed order (`inRowIdOrder`). Keep a key out of the cache key and out of the saved list. Give each call a time limit.
- Throw `ModelDetectionError` with a plain cause (`needs-sign-in`, `cannot-reach` or `check-failed`). Any other error counts as `check-failed`.
- Register a source with `registerDetectionSource` only when the provider's rows do not sit in the registry cache. The Claude providers and the extension agents do this. The core announces a list change with `ModelRegistry.announceCatalogChanged`, which keeps the cache. A provider that caches its rows there calls `runDetection` from `getModels` instead, and a click reaches it through `requestExplicitCheck`.

### Chat providers

These providers still use `BaseAIProvider`, not `BaseAgentProvider`.

| Provider ID | UI label | Transport style | Notes |
| --- | --- | --- | --- |
| `claude` | Claude Chat | Direct Anthropic SDK | Standard chat provider with tool calling but no MCP/file-agent loop. |
| `openai` | OpenAI | Direct OpenAI SDK | Standard chat/completions path. |
| `lmstudio` | LM Studio | Local OpenAI-compatible endpoint | Local-only chat provider. |

## What Makes An Agent Provider Different

Agent providers all advertise:

- `mcpSupport: true`
- `supportsFileTools: true`
- `resumeSession: true`
- `edits: true`

Those capabilities are defined in `packages/runtime/src/ai/server/types.ts` and are what the rest of the app uses to distinguish agents from chat providers.

At runtime, almost all agent-only behavior is shared by `packages/runtime/src/ai/server/providers/BaseAgentProvider.ts`, including:

- provider-session ID mapping
- permission request lifecycle
- abort/destroy behavior
- trust-check integration
- permission response polling
- best-effort raw message logging

If a provider is agentic but does **not** extend `BaseAgentProvider`, it will miss a large amount of expected app behavior.

## Current Agent Provider Patterns

The current codebase has three useful implementation shapes:

### 1. Direct SDK provider

`ClaudeCodeProvider.ts` talks to the SDK directly and handles provider-specific stream parsing inline.

Use this pattern when the upstream SDK already exposes the exact lifecycle you need and wrapping it in `AgentProtocol` would not buy much.

### 2. Protocol-backed provider

`OpenAICodexProvider.ts`, `OpenAICodexACPProvider.ts`, `OpenCodeProvider.ts`, and `CopilotCLIProvider.ts` all extend `BaseAgentProvider` but push provider-specific transport details into protocol adapters under `packages/runtime/src/ai/server/protocols/`.

Use this pattern when:

- you want a clean transport boundary
- the provider already emits structured events
- you expect to unit test transport and provider logic independently

`packages/runtime/src/ai/server/protocols/ProtocolInterface.ts` is the contract for this layer.

### 3. CLI-backed provider

We currently have two CLI-backed sub-patterns:

- **ACP CLI**: `CopilotCLIProvider`, `GeminiCodingAgentProvider`, and the deprecated `OpenAICodexACPProvider`
- **CLI/server hybrid**: `OpenCodeProvider` starts a subprocess-backed local server and then speaks HTTP/SSE through its SDK client

For new CLI integrations, prefer a structured protocol like ACP or JSON-over-stdio. Avoid PTY scraping unless there is no viable alternative.

## Transcript Pipeline Requirements

Adding an agent provider is not just a provider-class change. The transcript system expects raw provider messages to be reparsed into canonical events.

Current parser routing lives in:

- `packages/runtime/src/ai/server/transcript/processDescriptor.ts`
- `packages/runtime/src/ai/server/transcript/TranscriptTransformer.ts`
- `packages/runtime/src/ai/server/transcript/projectRawMessages.ts`

Current provider-to-parser mapping is:

- `claude-code` -> `ClaudeCodeRawParser`
- `openai-codex` -> `CodexRawParser`
- `openai-codex-acp` -> `CodexACPRawParser`
- `opencode` -> `OpenCodeRawParser`
- `copilot-cli` -> `CopilotRawParser`
- `grok-build` / `cursor-agent` -> `HeadlessAgentRawParser` (re-uses the protocol adapters' own `mapGrokRecord` / `mapCursorRecord` rather than re-decoding the wire shapes a second time)

If a new provider emits a new raw event shape, it needs a parser and parser registration. If it deliberately reuses an existing shape, document that and route it to the existing parser explicitly.

## Adding A New Agent Provider

This is the practical checklist for adding another agent provider.

### 1. Add the provider ID to runtime types

Update `packages/runtime/src/ai/server/types.ts`:

- add the new ID to `AI_PROVIDER_TYPES`
- update `isAgentProvider()`
- update any provider-specific model normalization helpers if needed

This file is the first place that should fail if a provider is only partially wired.

### 2. Implement the provider class

Create `packages/runtime/src/ai/server/providers/<YourProvider>.ts` and extend `BaseAgentProvider`.

At minimum, implement:

- `initialize(config)`
- `sendMessage(...)`
- `getCapabilities()`
- `getProviderName()`
- `getProviderSessionData(sessionId)`

Typical expectations:

- store and restore the upstream session/thread ID via `this.sessions`
- log raw input/output events so transcript migration can rebuild canonical events
- emit `promptAdditions` when document/system additions are injected
- honor aborts through `this.abortController`

If the provider has a clean transport boundary, also create a protocol adapter under `packages/runtime/src/ai/server/protocols/`.

### 3. Register it in factory + model discovery

Update:

- `packages/runtime/src/ai/server/ProviderFactory.ts`
- `packages/runtime/src/ai/server/ModelRegistry.ts`

If the provider has fixed or synthetic models, surface them there. If it discovers models dynamically, keep that logic inside the provider and let `ModelRegistry` call into it. A provider that can list its own models uses the shared model detection (see [Model detection](#model-detection)). It gets the saved list, the status and the New tag from the core, and it keeps no cache of its own.

### 4. Wire transcript parsing

Update parser selection and, if necessary, add a parser:

- `packages/runtime/src/ai/server/transcript/processDescriptor.ts`
- `packages/runtime/src/ai/server/transcript/TranscriptTransformer.ts`
- `packages/runtime/src/ai/server/transcript/projectRawMessages.ts`
- `packages/runtime/src/ai/server/transcript/parsers/*`

If the provider emits edit events, make sure the parser can reconstruct stable `providerToolCallId` values. That is what keeps diff rendering, file attribution, and transcript replay coherent.

### 5. Expose it through Electron settings and session creation

Update Electron-side provider plumbing:

- `packages/electron/src/renderer/store/atoms/appSettings.ts`
- `packages/electron/src/renderer/components/Settings/SettingsView.tsx`
- `packages/electron/src/renderer/components/Settings/SettingsSidebar.tsx`
- `packages/electron/src/preload/index.ts`
- `packages/electron/src/main/services/ai/AIService.ts`

This usually includes:

- default enabled/install state
- model loading
- connection testing
- provider toggles
- provider label/icon wiring
- session creation union types and IPC typing

### 6. Wire shared agent dependencies from Electron main

Most agent providers need startup-time injections from `packages/electron/src/main/index.ts` and related services:

- MCP config loader
- shell environment loader
- enhanced PATH loader
- session naming server port
- extension-dev server port
- session-context server port
- meta-agent server port
- trust checker
- permission pattern saver/checker
- security logger

If the provider supports native edit hooks, it may also need explicit file-write callbacks like the ACP Codex provider.

### 7. Add tests at the right layers

Minimum expected coverage:

- provider unit tests in `packages/runtime/src/ai/server/providers/__tests__/`
- transcript parser tests in `packages/runtime/src/ai/server/transcript/__tests__/`
- model discovery or normalization tests if relevant
- Electron-side behavior tests if the provider introduces new settings or lifecycle paths

## Extra Guidance For CLI-Based Agent Providers

If the new provider is driven by a CLI, there are a few extra requirements beyond the normal provider checklist.

### Prefer structured CLI protocols

Good:

- ACP over stdio
- JSON-RPC over stdio
- newline-delimited JSON events
- a local HTTP/SSE server spawned by the CLI

Bad:

- scraping ANSI terminal output
- parsing human-readable TTY status text
- relying on cursor movement or screen buffers

The existing codebase is set up for structured transports. `CopilotCLIProvider` and `GeminiCodingAgentProvider` are the closest templates for stdio/ACP integrations (`OpenAICodexACPProvider` is deprecated).

### Add CLI installation metadata

If we want the app to manage installation or detect presence, update:

- `packages/electron/src/main/services/CLIManager.ts`

That includes:

- the provider's CLI package name
- the executable command name
- install/check/upgrade logic if the defaults are insufficient

If the CLI needs custom path resolution, follow the Copilot pattern and add a provider-specific path loader.

### Make Electron's environment usable

GUI-launched Electron apps do not inherit a full shell environment. CLI-backed agents often fail unless they receive:

- the user's login-shell env
- an enhanced `PATH`
- any provider-specific auth/config env vars

Existing wiring for this already exists in `packages/electron/src/main/index.ts`. A new CLI provider should almost certainly receive the same injections.

### Decide where auth lives

Current CLI-backed agents fall into three auth patterns:

- provider CLI login only: `copilot-cli`, `grok-build`, `cursor-agent`
- CLI login with optional API key override: `openai-codex`
- provider-owned config/auth file: `opencode`

Document the auth contract clearly in the provider panel and keep the runtime consistent with it. Do not add `process.env` API key fallbacks.

### Think about packaged builds early

CLI providers that work in dev can still fail in packaged apps because of:

- `asar` path resolution
- missing bundled binaries
- ESM dynamic import issues
- executable location differences by platform

`OpenAICodexProvider` is the main example of extra packaged-build work: it resolves the Codex SDK/binary differently when running from a packaged Electron app.

## Suggested Templates

Use these as starting points depending on the integration style:

- **Anthropic/SDK-first agent**: `packages/runtime/src/ai/server/providers/ClaudeCodeProvider.ts`
- **SDK with protocol adapter**: `packages/runtime/src/ai/server/providers/OpenAICodexProvider.ts`
- **ACP / stdio CLI agent**: `packages/runtime/src/ai/server/providers/GeminiCodingAgentProvider.ts` (`OpenAICodexACPProvider.ts` is deprecated)
- **Open-source server-backed agent**: `packages/runtime/src/ai/server/providers/OpenCodeProvider.ts`
- **Minimal CLI-auth ACP agent**: `packages/runtime/src/ai/server/providers/CopilotCLIProvider.ts`
- **Headless per-turn NDJSON CLI agent**: `packages/runtime/src/ai/server/providers/HeadlessCliAgentProvider.ts` with `protocols/headless/HeadlessNdjsonProcess.ts`. Subclass the provider and write only a protocol adapter that maps the CLI's records onto `ProtocolEvent`s — see `GrokBuildProvider` / `CursorAgentProvider`, which are ~120 lines each.

### Choosing a transport

**Pick the surface that reports file edits as structured data, not the one that shares the most code.** ACP is tempting because four providers could share a client, but ACP has no authoritative file-change item: every ACP provider here is stuck on watcher-inferred attribution. Both `grok-build` and `cursor-agent` were measured across every surface their CLI offers before choosing, and both landed off ACP for exactly this reason.

Declare what you found in `packages/runtime/src/ai/server/providerFileTracking.ts`:

- `'structured'` — an authoritative change item with path plus diff or old/new text, with deletes and moves distinguishable. Earns `attributionMode: 'disabled'`; the filesystem watcher must not attribute on top of it.
- `'tool-args'` — edits arrive as tool calls naming the path before the write. Good enough for a pre-edit baseline; the watcher still runs.
- `'none'` — nothing usable; the watcher is the only source.

The settings panel states this to the user (`HeadlessCliProviderPanel`), because "file tracking" means materially different things at each level and a user should not have to guess which one they have.

## Provider Switching Rules

Started sessions cannot switch away from an agent provider or switch between agent providers after messages already exist. That rule is enforced by `shouldBlockStartedSessionProviderSwitch()` in `packages/runtime/src/ai/server/types.ts`.

This is intentional. Agent sessions carry provider-specific thread/session state that is not safely interchangeable across providers or transports.
