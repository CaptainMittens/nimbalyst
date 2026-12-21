Commit read: `3d9a344f3` (branch `feat/provider-model-detection`, worktree `nimbalyst-model-detection`). Date: 2026-12-20.

# Provider model detection: what each provider can report and what Nimbalyst must change

## How to read this file

- **Unverified** marks a claim I did not prove with a command or a file. Every other statement comes from a file or a command listed under Sources.
- Paths start at the repository root. `R` means `packages/runtime/src/ai`. `E` means `packages/electron/src`.
- The clean worktree has no `node_modules`. I read installed package types from the sibling worktree `nimbalyst-forked/node_modules`. Both worktrees sit on commit `3d9a344f3`. The installed Claude Agent SDK is 0.3.336. That equals the declared version (`packages/runtime/package.json:370`).
- `SDKD` means `nimbalyst-forked/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`. `ACPT` means `nimbalyst-forked/node_modules/@agentclientprotocol/sdk/dist/schema/types.gen.d.ts` (version 0.20.0).
- Every number comes from a command. Timings come from the saved output files in `/tmp/model-probe/`. The appendix keeps the key data in case macOS deletes `/tmp`.
- Rule 1 (use existing libraries first): section 10 names the library for each proposed part. It says "hand-written" with a reason where no library fits.

## Summary

1. **Claude can list its own models without a prompt.** The Agent SDK answered `supportedModels()` with 15 rows from an idle query. Wall time was 0.55 to 3.88 s. Nimbalyst cannot accept 2 of the 15 rows today: `claude-mythos-5-2` and `claude-mythos-5-1` throw "Invalid Claude Code variant". Nimbalyst also offers 1 model (`sonnet-4-6`) that the SDK does not list.
2. **Codex already detects its models.** `model/list` returned 9 models in 0.56 to 1.49 s. The built-in fallback list holds 14 ids, and 5 of them are not offered live. The parser silently drops one new effort level (`persistent`).
3. **Gemini lists 8 lines through `agy models`.** The filter regex kept all 8 (1.84 s). When the call fails, the provider swallows the error. The registry then caches a one-row list for up to 1 hour (from reading the code; I did not reproduce it).
4. **Copilot reports no models to Nimbalyst.** The code never reads a model from Copilot and never sends one. ACP reports models as `configOptions` with category `model` (stable). Part B shows that ACP removed the old `models` field on 2026-06-01, and that the Copilot changelog says Copilot sends model config options. The Copilot CLI is not installed here, so live replies are unverified.
5. **Shared gaps.** Only OpenCode saves its list to disk. The `ai:model-catalog-changed` event fires only for a deprecated provider. The extension `dynamic` flag is never read. All fixes below use libraries or code the repo already has. No new dependency is needed if the saved-list check stays in the Electron package, where `zod` is declared.
6. **Provider APIs and other tools (Part B, at the end of this file).** Ask the agent for its list, and call the vendor only when no agent exists. API lists rarely say "chat", so use the provider's own flag first. Make "New" a local first-seen record with a silent first-run baseline. Layer the lists: built-in, then saved, then live.

## Corrections to the starting facts

| The brief said | What the code shows |
|:--|:--|
| The Codex catalog sits under `providers/` | It is `R/server/protocols/codexAppServer/modelCatalog.ts`. The `model/list` request is at line 112. |
| `claudeCustomModels.ts:115` holds the custom-model logic | Line 115 is only a section divider. The real functions are `resolveClaudeModelPicker` (`R/claudeCustomModels.ts:134`) and `withClaudeCustomModels` (`:180`). |
| A "dynamic flag" sits at `extension.ts:46` | It is a type: `AiAgentProviderModelDiscovery` is `'static'` or `'dynamic'` (`packages/extension-sdk/src/types/extension.ts:46`). The required field `modelDiscovery` (`:167`) uses it. The host never reads that field. `AgentProtocol` has no `listModels`. |
| `CopilotACPProtocol.ts` sits under `providers/` | It is `R/server/protocols/CopilotACPProtocol.ts`. |
| (Path note) `registerModelHandlers.ts` | It is `E/main/services/ai/ipc/registerModelHandlers.ts`, not `E/main/ipc/`. |

## 1. Claude: `supportedModels()` and `ModelInfo`

### 1.1 Short answers

| Question | Answer |
|:--|:--|
| Does `initializationResult()` carry the model list? | Yes. `initializationResult().models` holds the same rows as `supportedModels()`. The two were equal in all 4 runs. Types: `SDKControlInitializeResponse` (SDKD:5181) has `models: coreTypes.ModelInfo[]` (SDKD:5187). |
| Does the init message carry it? | No. The `system/init` message type `SDKSystemMessage` (SDKD:6868) holds one `model: string`, the model of the turn. |
| Can an idle streaming input answer with no prompt? | Yes. I passed an input stream that never yields a message. Both calls resolved. The CLI sent no message while idle (`messageTypesSeenWhileIdle` was empty in 4 of 4 runs). |
| Where are the methods? | `initializationResult()` SDKD:3389. `reinitialize()` SDKD:3415. `supportedModels()` SDKD:3428. `query()` SDKD:3693. |

### 1.2 The `ModelInfo` type (SDKD:1556-1597)

| Field | Type | Meaning in the type file |
|:--|:--|:--|
| `value` | string | "Model identifier to use in API calls" |
| `resolvedModel` | string, optional | The wire model id that the `value` resolves to (example: `sonnet` to `claude-sonnet-5`). The doc says it "lets hosts match a persisted explicit id against the alias row that covers it". |
| `displayName` | string | Human-readable name |
| `description` | string | Text about the model |
| `supportsEffort` | boolean, optional | |
| `supportedEffortLevels` | list of `low`, `medium`, `high`, `xhigh`, `max`; optional | |
| `supportsAdaptiveThinking` | boolean, optional | |
| `supportsFastMode` | boolean, optional | |
| `supportsAutoMode` | boolean, optional | |

The type has no context-window field and no `[1m]` flag. Real output has two more fields that the type file does not declare: `overflow` (true on 10 rows) and `supportsThinkingOff` (0 matches for either word in `sdk.d.ts`). Their meaning is unverified. See 1.5.

### 1.3 The probe

Script: `/tmp/model-probe/claude-models.mjs`. It imports `query` from the forked SDK. It passes an input stream that never yields. It sets `settingSources: []`, `strictMcpConfig: true`, `persistSession: false` and an empty working folder. It removes any key variables from the environment, so it uses the existing login. It sends no prompt. It prints no email and no organization name. Hard limit 45 s.

| Run | Binary | Wall time | `initializationResult()` | Rows |
|:--|:--|:--|:--|:--|
| 1 | Bundled with the SDK, Claude Code 2.1.336. First start. | 3.88 s | 3,482 ms | 15 |
| 2 | Same binary, run again | 0.55 s | 158 ms | 15, same `value` list as run 1 |
| 3 | Your own CLI (`~/.local/bin/claude`), version 2.1.353 | 0.61 s | 209 ms | 15, same `value` list as run 1 |
| 4 | Bundled, plus an inline `settings.modelPicker` with one option | 0.70 s | 305 ms | 16 (the custom row came last) |

- `supportedModels()` took 0 ms after `initializationResult()` (the SDK has the rows already). The SDK import took 45 to 50 ms.
- `accountSummary.apiProvider` was `firstParty` in every run.
- The 15 `value` strings are identical in runs 1, 2 and 3 (same SHA-1 prefix `657e7ea0ddcf`).
- The cold first run is slower. The cause is unverified (a disk cache is likely).

### 1.4 The 15 rows (run 1)

"Effort 5" means low, medium, high, xhigh, max. "Effort 4" means no xhigh. Row 1 and row 2 point to the same model.

| # | `value` | Resolves to | `displayName` | Effort | Fast mode | Thinking off | `overflow` |
|:--|:--|:--|:--|:--|:--|:--|:--|
| 1 | `default` | `claude-opus-5-5` | Default (recommended) | 5 | yes | no | - |
| 2 | `opus` | `claude-opus-5-5` | Opus 5.5 | 5 | yes | no | - |
| 3 | `fable` | `claude-fable-5-2` | Fable 5.2 | 5 | yes | no | - |
| 4 | `sonnet` | `claude-sonnet-5-5` | Sonnet 5.5 | 5 | - | no | - |
| 5 | `haiku` | `claude-haiku-5-5` | Haiku 5.5 | 5 | - | no | - |
| 6 | `claude-fable-5-1` | same | Fable 5.1 | 5 | - | no | yes |
| 7 | `claude-haiku-4-5-20251001` | same | Haiku 4.5 | none | - | yes | yes |
| 8 | `claude-sonnet-5` | same | Sonnet 5 | 5 | - | yes | yes |
| 9 | `claude-opus-5` | same | Opus 5 | 5 | yes | yes | yes |
| 10 | `claude-fable-5` | same | Fable 5 | 5 | - | no | yes |
| 11 | `claude-opus-4-8` | same | Opus 4.8 | 5 | yes | yes | yes |
| 12 | `claude-opus-4-7` | same | Opus 4.7 | 5 | - | yes | yes |
| 13 | `claude-opus-4-6` | same | Opus 4.6 | 4 | - | yes | yes |
| 14 | `claude-mythos-5-2` | same | Mythos 5.2 | 5 | yes | no | yes |
| 15 | `claude-mythos-5-1` | same | Mythos 5.1 | 5 | - | no | yes |

- 6 rows support fast mode (counted). 6 rows have `supportsThinkingOff: true` (counted). 14 of 15 rows support adaptive thinking and auto mode; only `claude-haiku-4-5-20251001` lacks both.
- The 2 Mythos rows have an empty `description`.
- The 5 alias rows (1 to 5) follow the newest model. The other 10 rows are fixed versions.

### 1.5 Comparison with Nimbalyst's 13 hand-made variants

I compared `CLAUDE_CODE_VARIANTS` (`R/server/types.ts:344`) with the SDK rows by command.

- 12 of 13 variants match an SDK row through `CLAUDE_CODE_PINNED_SDK_MODELS` (`R/modelConstants.ts:407-421`). For those 12, the hand-made label plus version (`CLAUDE_CODE_MODEL_LABELS` `:386`, `CLAUDE_CODE_VARIANT_VERSIONS` `:370`) equals the SDK `displayName` exactly.
- `sonnet-4-6` (pin `claude-sonnet-4-6`) has no SDK row. Nimbalyst offers it. Whether the API still accepts it is unverified.
- The SDK has 2 rows that Nimbalyst has no variant for: `claude-mythos-5-2` and `claude-mythos-5-1`. No `.ts`, `.tsx` or `.swift` file under `packages` mentions "mythos" (0 files).
- `supportsThinkingOff` agrees with Nimbalyst's `canDisableClaudeThinking` (`R/modelConstants.ts:428-434`) on 13 of 14 rows (I left out `default`). The one difference is `claude-haiku-4-5-20251001`: the regex says no, the SDK says yes. The code comment at `:423-427` says the rule mirrors the CLI's `rejects_disabled_thinking` capability. That fits the data. It is still an inference, because the SDK field is undeclared.
- The app has no Claude fast-mode code (0 matches for `fastMode` or `supportsFast` in `R` and `E` outside tests). `supportsFastMode` has no consumer today.

### 1.6 What changes the list

- `availableModels` narrows it. SDKD:7953 documents this, and the `claim()` doc at SDKD:10643-10652 repeats it. The doc says enterprise administrators set it in managed settings.
- `modelPicker` adds custom rows after the built-in rows (SDKD:7975-8000). Run 4 confirmed it: the custom row (`value` `Fast`, `displayName` `Fast Router`) came last, with capabilities copied from its `behavesAs` model (effort low to max, fast mode, adaptive thinking, auto mode). With `replaceBuiltInOptions: true` the list would shrink to Default plus the custom rows (SDK doc only; not tested).
- CLI version. The `behavesAs` doc says a catalog row for a model the CLI version does not know is not offered until Claude Code updates. Runs 1 to 3 used 2 CLI versions and gave the same 15 values.
- Account and plan. I tested one account. Whether the list varies by plan is unverified.
- With `settingSources: []` the SDK reads no user settings (SDKD:2487-2495: "SDK isolation mode"). The user's `modelPicker` and `availableModels` then have no effect. Whether managed (enterprise) settings still narrow the list in isolation mode is unverified.
- This user's own `~/.claude/settings.json`: the keys `modelPicker` and `availableModels` are absent; the keys `model`, `hooks` and `env` exist (checked with `jq has(...)`; I printed no values). So these two settings could not skew the probe results, even without isolation mode.

### 1.7 Cost and risk

- Each call starts a full Claude Code child process. The SDK doc says a parked process holds about 230 to 260 MB (SDKD:3056-3062). I did not measure that.
- Warm wall time is 0.55 to 0.70 s. Cold was 3.88 s in this dev setup. The packaged-app cost is unverified.
- User hooks run when user settings load. SDKD:2030 says SessionStart hook events are always emitted. Nimbalyst's session code loads `user` and `project` settings by toggle (`R/server/providers/claudeCode/sdkOptionsBuilder.ts:318-334`). A detector must not copy that block. Use `settingSources: []`.
- `ai:getModels` runs on every model-picker render (comment at `E/main/services/ai/ipc/registerModelHandlers.ts:203-205`). `ai:getAllModels` clears the whole registry cache on each call (`:28`). Detection needs its own cache, or each picker render would start a process.
- The registry never caches Claude catalogs (`R/server/ModelRegistry.ts:86-89`). The reason in the code comment is that the catalog is "a static list plus the user's Claude settings `modelPicker`", and re-reading those small files lets an edit show up without a restart. Keep that rule for the cheap settings overlay. Put the detection cache inside the detector.

### 1.8 Proposed shape of the Claude detector

1. Use `query()` from `@anthropic-ai/claude-agent-sdk` (declared). Copy the pattern in `R/server/providers/claudeCode/mcpAppControlQuery.ts:9-35`. That file already opens an idle query, drains the iterator and awaits `initializationResult()`.
2. Idle input: reuse `createPersistentPromptStream()` (`sdkOptionsBuilder.ts:130`). Do not write a new generator.
3. Child process: reuse `trackClaudeQueryProcess` (`claudeQueryProcess.ts:5`) and `CLAUDE_QUERY_EXIT_GRACE_MS` (`mcpAppControlQuery.ts:6`). End the stream with `controller.end(...)`, wait for exit, then call `close()`.
4. Binary: use the binary the session uses. For `claude-code`, that is `resolveClaudeAgentCliPath` (`sdkOptionsBuilder.ts:336-356`). For `claude-code-cli`, it is the user's `claude`. The two lists were identical today (runs 1 and 3).
5. Options: `settingSources: []`, `strictMcpConfig: true`, `persistSession: false`, an empty temp folder as `cwd`, and a hard timeout. The slowest run took 3.88 s.
6. When to run: in the background at app start. At the first picker open if no list exists. On an explicit refresh (`ai:clearModelCache`, `registerModelHandlers.ts:95-98`; the Settings view calls it at `SettingsView.tsx:654` and `:824`). After a login or CLI path change. Never inside the render path.
7. Keep Nimbalyst's `modelPicker` overlay (`withClaudeCustomModels`). With `settingSources: []` the SDK adds no custom rows, so no row appears twice.
8. Save the result (section 7), then announce it (section 8).

## 2. Accepting any `supportedModels()` value

### 2.1 What happens today with an unknown value

| Path | File:line | Result for `claude-code:claude-mythos-5-2` |
|:--|:--|:--|
| Build the identifier | `R/server/ModelIdentifier.ts:195-199` | Throws "Invalid Claude Code variant". `tryParse` (`:145-151`) then returns `null` for every caller. |
| Start an SDK session | `R/server/types.ts:397-399` | Throws "Unsupported Claude Agent model". The session cannot start. |
| Start a CLI session | `E/main/services/ai/claudeCliSpawnConfig.ts:63` | Returns `undefined` for `claude-code-cli:<unknown>`. The CLI starts with its default model and shows no error. |
| Show a label | `R/modelLabels.ts:90` and `:100` | Falls back to `'sonnet'`. The label reads "Sonnet 5.5". |

### 2.2 Touch points

16 non-test files use the Claude variant tables (counted by command; one of them only in a comment). The rows below cover each one.

| Area | File:line | What happens today | Change |
|:--|:--|:--|:--|
| Identifier check | `R/server/ModelIdentifier.ts:24`, `:175-204` | A closed list. `custom/` ids skip it (`:176-180`). Other providers accept raw ids (`:206-215`). | Accept a full Claude id (`claude-` followed by letters, digits, dots, hyphens) as a verbatim id. Keep the `-1m` suffix rule (`:24`). Hand-written: one format test. |
| Variant names and inputs | `R/modelConstants.ts:317-364` (`ClaudeCodeVariant` `:317`, accepted inputs `:326`, input map `:346`, `normalizeClaudeCodeVariant` `:366`) | 13 names plus 4 input aliases (`opus-5-5`, `sonnet-5-5`, `fable-5-2`, `haiku-5-5`). | Build "full id to variant" from `CLAUDE_CODE_PINNED_SDK_MODELS`, so `claude-opus-4-8` and `opus-4-8` become one id. Unknown full ids stay verbatim. |
| SDK model string | `R/server/types.ts:344`, `:358-400` | Pin lookup through the closed list (`:373`), then throw (`:397-399`). | Pass a full `claude-` id through unchanged, as the `custom/` path does (`:366-369`). |
| CLI argument | `E/main/services/ai/claudeCliSpawnConfig.ts:40-64` | Silent default model (see 2.1). | Follows from the identifier change. A bare full id already passes through (`:64`). |
| Labels | `R/modelLabels.ts:42-62`, `:87-100`; `E/renderer/utils/modelUtils.ts:51`, `:95`; `E/main/ipc/BlitzHandlers.ts:46-48` | Closed lookups. Blitz casts to `ClaudeCodeVariant` and indexes the label tables, which gives `undefined`. | Look up the detected `displayName` first. Then derive a label from the id. iOS already does this (`packages/ios/NimbalystNative/Sources/Utils/ModelLabel.swift:82-99`, `genericLabel`). Never default to Sonnet. |
| Hand tables | `R/modelConstants.ts:370-421` | Versions, labels and pins. | Keep them as the fallback when detection is not available. Take the name and the pin of alias rows from the detected `displayName` and `resolvedModel`. |
| Catalog rows | `R/server/providers/ClaudeCodeProvider.ts:4602-4635`; `ClaudeCodeCliProvider.ts:84-109` | Loop over `CLAUDE_CODE_VARIANTS`, add `-1m` rows for `opus` and `fable`, then the custom overlay. | Build rows from the detected list when one exists. Use the static loop when it does not. |
| `-1m` rows and context window | `R/modelConstants.ts:463-512` (`CLAUDE_CODE_NATIVE_1M_VARIANTS` `:463`, `CLAUDE_CODE_VARIANTS_WITH_1M` `:499`, `baseContextWindowForVariant` `:508`) | `ModelInfo` has no such field. | Keep these hand-made. The comments at `:436-499` give a billing reason: an explicit `[1m]` costs usage credits on Pro. The SDK path corrects the window at run time from `modelUsage` (`resolveClaudeCodeParentContextWindow`, `:549`). A new model gets the 200k seed until then (`:508-512`; `E/main/services/ai/claudeCliContextUsage.ts:98-105`). |
| Effort levels | `R/server/effortLevels.ts:64`, `:87`, `:116`, `:155`; `R/server/ModelRegistry.ts:150`; `R/server/types.ts:429` | Claude rows carry no `effortLevels`. The ceiling is `max` for every Claude id (`:64`). By reading `getAvailableEffortLevels` (`:183-190`), the picker therefore offers `xhigh` for Opus 4.6, and the SDK says it has none. The run-time effect is unverified. | Set `effortLevels` from `supportedEffortLevels`. The renderer already registers levels from every picker row (`ModelSelector.tsx:194`; `AvailableModelsSection.tsx:45`). Main registers them only for `openai-codex` (`ModelRegistry.ts:150`). Extend that line to the Claude providers. Copy the levels onto the `-1m` rows, because the registry keys by exact id. |
| Thinking switch | `R/modelConstants.ts:428-434` | A hand-made regex. | Optional. Read `supportsThinkingOff` when present. Fall back to the regex. The field is undeclared, so read it with a cast. |
| Saved allow-list | `E/main/services/ai/claudeCodeModelReconcile.ts:10-15`, `:39-55`; `E/main/services/ai/AIService.ts:962-982`; `E/main/services/ai/enabledModelCatalog.ts:44` | A user with an explicit allow-list would not see a new model. On this Mac the Claude allow-list count is 0 (allow all) and the known-variant snapshot holds 13 ids. | Call `reconcileClaudeCodeModels(models, known, detectedIds)` after each detection. The third parameter already exists (`:42`). |
| Phone catalog | `E/main/services/sync/mobileModelCatalog.ts:89-92` | Loops `CLAUDE_CODE_VARIANTS`. | Loop the detected ids as well. iOS can label an id by itself. |
| Other readers | `E/main/services/ai/aiServiceUtils.ts:285`; `R/electronMain.ts:123-125`; `R/claudeCustomModels.ts:87` (`variantForBehavesAs`) | Closed-list lookups. | Review each one. |

### 2.3 What each SDK field becomes

| SDK field | Use in Nimbalyst |
|:--|:--|
| `value` | The model part of the id. A known alias or pin keeps today's id (`opus`, `opus-4-8`). An unknown value becomes `claude-code:<value>`. |
| `resolvedModel` | Match rows to known variants (reverse of `CLAUDE_CODE_PINNED_SDK_MODELS`). The SDK doc built this field for exactly that use. |
| `displayName` | The row name (`Claude Agent · Opus 5.5`) and the short label. |
| `description` | Tooltip text. Optional. |
| `supportedEffortLevels` | `AIModel.effortLevels` (`R/server/types.ts:429`). |
| `supportsFastMode`, `supportsAutoMode`, `supportsAdaptiveThinking` | No consumer today. Skip them in the first version. |
| `overflow`, `supportsThinkingOff` | Undeclared. Skip or read with a cast. |

### 2.4 The `-1m` suffix

The SDK list has no `[1m]` row and no context-window field. Keep `-1m` rows hand-made (`CLAUDE_CODE_VARIANTS_WITH_1M`, `R/modelConstants.ts:499`). A detected model gets no `-1m` row unless the lead adds it to that list. The suffix code stays as it is (`R/server/ModelIdentifier.ts:24`, `:187-193`).

### 2.5 Custom models (`custom/`)

- `claude-code:custom/<name>` passes the identifier check (`ModelIdentifier.ts:176-180`). The SDK and the CLI get the name verbatim (`R/server/types.ts:366-369`; `claudeCliSpawnConfig.ts:47-49`). No change is needed.
- Order differs. `withClaudeCustomModels` (`R/claudeCustomModels.ts:180-205`) puts custom rows first. The SDK puts `modelPicker` rows last (SDKD:7998; run 4).
- Nimbalyst reads `modelPicker` from user, project and local settings (`claudeCustomModels.ts:134`; `docs/AI_PROVIDER_TYPES.md:46`). The SDK doc says the CLI honors it only from managed, SDK and user settings (SDKD:7972-7975). This mismatch exists today.
- With `settingSources: []` the SDK never sees the user's `modelPicker`. The overlay stays the only source of custom rows.
- Option for later (unverified for gateways): pass the user's `modelPicker` as inline `settings`. Run 4 shows that works with no file written. The SDK then returns capability flags computed from `behavesAs`. The app could drop its own `behavesAs` mapping for custom rows.

### 2.6 Open or closed validation

Recommendation: accept any full id that starts with `claude-`. A typo then fails at the API, not at `ModelIdentifier`. The reason is start-up order. A saved id such as `claude-code:claude-mythos-5-2` must parse at load time, before detection finishes. A check gated on the detected list would reject it. `docs/AI_PROVIDER_TYPES.md:48` says "Unknown non-custom ids still throw". That line needs an update. This is a decision for the lead (section 12).

## 3. Codex: `model/list`

### 3.1 Probe results

Script: `/tmp/model-probe/codex-models.mjs`. It starts `codex app-server --listen stdio://` (the command Nimbalyst runs), sends `initialize`, the `initialized` notice and `model/list`. It sends no prompt and starts no thread.

| Binary | Wall time | `initialize` done | `model/list` done | Pages | Entries | Hidden |
|:--|:--|:--|:--|:--|:--|:--|
| Homebrew `codex-cli 0.167.0` | 1.49 s | 606 ms | 1,248 ms | 1 | 9 | 0 |
| Bundled `0.177.1` (`node_modules/@openai/codex-darwin-arm64`) | 0.56 s | 308 ms | 312 ms | 1 | 9 | 0 |

- The 9 ids are identical for both binaries: `gpt-6.3-astra` (the default, `isDefault: true`), `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-luna`.
- `upgrade` is `null` on all 9 rows. Every row lists the service tier `priority`.
- Effort levels: 7 rows list low, medium, high, xhigh, max, ultra. `gpt-6-luna` and `gpt-5.6-luna` stop at max. In bundled 0.177.1, `gpt-6.3-astra` also lists `persistent`.
- The `initialize` reply has 4 keys (`userAgent`, `codexHome`, `platformFamily`, `platformOs`). I did not print their values.

### 3.2 Fields Nimbalyst reads (`R/server/protocols/codexAppServer/modelCatalog.ts:40-71`)

| Field | Use |
|:--|:--|
| `data`, `nextCursor` | Paging. Up to 10 pages (`:34`). |
| `model` (else `id`) | The model id (`:49-51`). |
| `displayName` | The row name. |
| `hidden` | Read at `:63`. Filtered later. |
| `isDefault` | Parsed at `:64`. No code reads it (0 other readers). |
| `supportedReasoningEfforts[].reasoningEffort` | Kept only if the value is in `EFFORT_LEVELS` (`:53-56`). |
| `serviceTiers[].id === 'priority'`, else `additionalSpeedTiers` contains `'fast'` | The `supportsCodexFast` flag (`:57-59`). |

Not read by any app code: `upgrade`, `upgradeInfo`, `defaultReasoningEffort`, `inputModalities`, and the other optional fields. The request never sends `includeHidden` (`:112` sends `{cursor}` or `{}`).

Codex's own JSON Schema (from `codex app-server generate-json-schema`, version 0.167.0): `ModelListParams` has `cursor`, `includeHidden`, `limit`. `ModelListResponse` has `data` (required) and `nextCursor`. `Model` requires `defaultReasoningEffort`, `description`, `displayName`, `hidden`, `id`, `isDefault`, `model` and `supportedReasoningEfforts`. In that schema a reasoning effort is any non-empty string, not a closed list. New levels (such as `persistent`) will keep appearing.

### 3.3 Filter and fallback

- **Filter.** `OpenAICodexProvider.getModels` drops entries with `hidden` (`R/server/providers/OpenAICodexProvider.ts:630`). Today the filter changes nothing. Codex's own cache `~/.codex/models_cache.json` holds 13 models. 9 have `visibility: "list"` and are identical to the live ids. 4 have `visibility: "hide"` (`gpt-reserve`, `gpt-5.6-sol`, `gpt-5.6-terra`, `codex-auto-review`). The server leaves the 4 hidden ones out of the default `model/list` reply.
- **Effort filter.** The `EFFORT_LEVELS` filter (`modelCatalog.ts:56`) drops `persistent` with no log line.
- **Fallback.** If the catalog has no visible model, the provider uses the SDK list or the built-in `FALLBACK_MODELS` (`OpenAICodexProvider.ts:146-171`, 14 ids; `:634-637`). Compared by command with the 9 live ids: 5 fallback ids are not offered live (`gpt-5.4`, `gpt-5.4-mini`, `gpt-5.5`, `gpt-5.6-sol`, `gpt-5.6-terra`). 0 live ids are missing from the fallback.
- **Error handling.** `getModelsFromCatalog` catches every error and returns `[]` (`:660-663`). The registry's own safety net, `staleModels ?? []` (`R/server/ModelRegistry.ts:154-157`), runs only when a provider throws. Here nothing throws. So a failed `model/list` puts the stale-wrong fallback list into the 1-hour cache (from reading the code; not reproduced).
- **Saved list.** None. The registry keeps a stale list in memory only.

Codex's own cache holds `context_window` fields that `model/list` lacks. It is an internal Codex file. Do not read it.

### 3.4 Proposed changes

1. Throw (or return a "failed" marker) when `model/list` fails, so the last good list survives (section 7).
2. Save the last good list. Keep `FALLBACK_MODELS` as the final fallback.
3. Log dropped effort levels. Do not drop them silently.
4. Optional: replace the hand-written `parseCodexModelListPage` with types from `codex app-server generate-ts` or a `zod` schema. Whether the generated bindings compile under the repo's TypeScript settings is unverified. `codex app-server --help` lists both generators.

Libraries: the existing `JsonRpcClient` (`R/server/protocols/codexAppServer/jsonRpcClient.ts:53`, built on `node:readline`). No new library.

## 4. Gemini: `agy models`

### 4.1 Probe result

Command: `timeout 30 agy models` (agy 1.6.1 at `~/.local/bin/agy`). Exit 0, wall time 1.84 s. stderr said "Fetching available models...". stdout had 8 lines (tab between id and label):

```
gemini-helium-high      Gemini Helium (High)
gemini-helium-xhigh     Gemini Helium (XHigh)
gemini-helium-medium    Gemini Helium (Medium)
gemini-helium-low       Gemini Helium (Low)
gemini-4-hydrogen-high      Gemini Hydrogen (High)
gemini-4-hydrogen-xhigh     Gemini Hydrogen (XHigh)
gemini-4-hydrogen-medium    Gemini Hydrogen (Medium)
gemini-4-hydrogen-low       Gemini Hydrogen (Low)
```

`agy models --help` shows only `-h` and `--help`. There is no JSON flag.

### 4.2 What the regex drops

I copied the regex from `R/server/providers/geminiAntigravity/agyModels.ts:91` verbatim and ran it on the 8 lines (after the ANSI strip at `:90`). Result: kept 8, dropped 0. After the family collapse (`AGY_EFFORT_SUFFIX`, `R/server/agentCapabilities.ts:228`), Nimbalyst shows 2 family rows (`gemini-helium`, `gemini-4-hydrogen`) plus the default row.

The regex keeps only lines that start with `gemini-`. It drops the progress text ("Fetching models...") and any non-Gemini row, such as a `claude-` row.

### 4.3 Why the regex exists

No comment states a reason. `git log -S` finds one commit: `f40777ab9` (2026-12-03, "feat: run Gemini coding sessions with the Antigravity CLI", Refs #2005 and #2017). It created the file and the regex together. The message gives no reason. The reason below is inferred (unverified):

- The test `R/server/providers/geminiAntigravity/__tests__/nativeSession.test.ts:342-347` feeds a progress line ("Fetching models") and a row `claude-a` that the parser must drop. The same commit as the regex (`f40777ab9`) added this test (`git log -S"Fetching models"`).
- The test at `:349-370` (added in `858c301f4`, 2026-12-04) feeds a `claude-opus-5-5-low` row that must be dropped.
- `GeminiCodingAgentProvider.ts:308` says "agy lists the same gemini-* keys the desktop does".

So the filter keeps the Gemini provider free of other vendors' models and of progress text.

### 4.4 The live list changes fast

The test fixture added on 2026-12-04 (the test is named "lists the live agy catalog") lists three effort families (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`) and four standalone ids. Today's live output has two families (`gemini-helium`, `gemini-4-hydrogen`) and no standalone id. If the fixture mirrored the live list that day (unverified), then within 16 days 2 of the 3 families vanished and 1 appeared. A saved id such as `antigravity-gemini-agent:agy/gemini-4-carbon` is no longer offered. Whether agy rejects it at run time is unverified.

### 4.5 Error handling and caching

- `listAgyModels` has a 10 s timeout (`agyModels.ts:153-157`). It always puts `antigravity-gemini-agent:agy/default` first (`:146-150`).
- On any error it returns only the default row (`:159-162`). The code comment says a fresh install may need a login first. The same path also hides timeouts and crashes.
- The registry then treats `[default]` as a good answer and caches it (`ModelRegistry.ts:66`, `:92`; from reading the code). The list stays one row until the cache expires or Settings clears it.
- `GeminiCodingAgentProvider.getModels` returns `[]` when `agy` is missing (`R/server/providers/GeminiCodingAgentProvider.ts:265-269`; `agy` path lookup `agyModels.ts:28-77`).
- The turn path never calls `agy models`. It reads the cached catalog (`GeminiCodingAgentProvider.ts:295-309`).

### 4.6 Proposed changes

1. Tell "login needed" or "empty list" apart from "call failed". Throw on failure so the last good list survives.
2. Save the last good list (section 7).
3. Keep the user's selected model in the list, marked `unavailable`, when `agy` stops reporting it. `AIModel.unavailable` (`R/server/types.ts:418`) exists for this, and OpenCode uses it (`getRetainedModelIds`).

Library: `node:child_process` `execFile` (already used). Parsing: hand-written, because `agy` prints plain text and has no JSON mode, and no library parses this format.

## 5. Copilot: ACP `session/new`

### 5.1 What ACP can report (`@agentclientprotocol/sdk` 0.20.0)

| Source | Field | Stability | Types |
|:--|:--|:--|:--|
| `session/new` reply | `configOptions` (list of `SessionConfigOption`) | Stable | `NewSessionResponse` ACPT:3099, `configOptions` ACPT:3113, `SessionConfigOption` ACPT:3967 |
| `session/new` reply | `models` = `SessionModelState{availableModels, currentModelId}` | **Unstable** ("may be removed or changed at any point") | ACPT:3123, `SessionModelState` ACPT:4260, `ModelInfo{modelId, name, description?, _meta?}` ACPT:2356 |
| Choose a model | `session/set_config_option`, or `session/set_model` | `set_model` is unstable | `SetSessionModelRequest` ACPT:4517 |

A `configOptions` entry has a `category` of `mode`, `model`, `thought_level` or a custom string (ACPT:4010). The doc says the category is a display hint and "MUST NOT be required for correctness". Match the option by `id`, as the Codex code does.

### 5.2 What Nimbalyst does with Copilot

- `CopilotCLIProvider.getModels` returns one fixed row, `copilot-cli:default` ("Copilot (default)") (`R/server/providers/CopilotCLIProvider.ts:181-189`).
- The resolved model goes only into `sessionOptions` and `_initData` (`:302-320`).
- `CopilotACPProtocol` spawns `copilot --acp --stdio` (`R/server/protocols/CopilotACPProtocol.ts:76`) and sends `initialize` with `protocolVersion: 1` (`:192-196`).
- `createSession` (`:210-237`) reads only `result.sessionId` (`:220`). It keeps the whole reply in `raw: { result }` (`:226`). So `result.models` and `result.configOptions` are already stored, and nothing reads them.
- The file contains no word "model" (0 matches). It never sends a model and never reads a list.
- It also writes its own JSON-RPC (`sendRequest`, `:163`), while `CodexACPProtocol.ts` and `GrokACPProtocol.ts` use `ClientSideConnection` and `ndJsonStream` from `@agentclientprotocol/sdk`.

The Copilot CLI is not installed (`command -v copilot` found nothing; also not in `~/.local/bin` or `/opt/homebrew/bin`). Live behavior is unverified: whether it returns `models`, `configOptions` or both, and whether `session/new` needs a login.

### 5.3 Patterns to copy

- Read the reply: `OpenAICodexACPProvider.recordReportedModels` (`R/server/providers/OpenAICodexACPProvider.ts:246-263`) reads `availableModels[].modelId` and `name`. `OpenAICodexACPProvider.ts:430-431` calls it on `session.raw.models`, then notifies the registry. `GrokACPProtocol.ts:247` and `:277` keep `models` the same way.
- Use `configOptions`: `CodexACPProtocol.ts:1480-1550` prefers a select option with `id === 'model'`. It falls back to `session/set_model`. The `agy acp` path uses it.
- Both patterns keep the list in memory only (`OpenAICodexACPProvider.ts:240`). Combine them with the saved list (section 7).

### 5.4 Proposed changes

1. After `session/new`, read `raw.result.configOptions` (model option) first, then `raw.result.models`. Keep the id and name.
2. Record the list the way `recordReportedModels` does. Save it (section 7). Announce the change (section 8).
3. Send the user's pick back (`session/set_config_option` for `model`, or `session/set_model`). Reuse the logic at `CodexACPProtocol.ts:1480-1550`. Without it a longer list changes nothing, because `CopilotACPProtocol` ignores `options.model` today.
4. A list exists only after a session starts. For a list before the first session, start `copilot --acp --stdio`, call `initialize` and `session/new` in an empty folder, read the reply and stop the process. Whether that is cheap and safe without a login is unverified.

Libraries: `@agentclientprotocol/sdk` types (`SessionModelState`, `SessionConfigOption`; declared at `packages/runtime/package.json:369`). To check the reply, the SDK ships its own `zod` schemas: `zNewSessionResponse`, `zSessionModelState` and `zModelInfo` in `dist/schema/zod.gen.js` (`zModelInfo` line 605, `zSessionModelState` line 1680, `zNewSessionResponse` line 1715). The package does not re-export them from its typed entry. A deep import should work, because the package has no `exports` map (`exports: null`). Whether the app's bundler accepts it is unverified. The SDK declares a `zod` peer dependency (`^3.25.0 || ^4.0.0`); the Electron package declares `zod ^4.0.0`; `packages/runtime` does not. The alternative is the existing hand-written `recordReportedModels`.

## 6. Extension agents: `dynamic` discovery

### 6.1 What the contract says

- `AiAgentProviderModelDiscovery` is `'static'` or `'dynamic'` (`packages/extension-sdk/src/types/extension.ts:46`). The doc at `:35-45` says a `dynamic` provider "exposes a `listModels()` method on its protocol implementation" and the host "calls it lazily and caches the result for the session".
- The required field `modelDiscovery` (`:167`) carries the choice. The field `models` (`:175`) holds the static list. Its doc (`:170-174`) says the host ignores `models` for `dynamic`.

### 6.2 What the host does

- The host never reads `modelDiscovery`. A search of `packages` finds it only in the SDK types and one test (`packages/extension-sdk/src/__tests__/manifestValidation.agentProviders.test.ts:19`).
- `AgentProtocol` (`packages/extension-sdk/src/agents/AgentProtocol.ts:237`) has `createSession`, `resumeSession`, `forkSession`, `sendMessage`, `abortSession`, `cleanupSession` and an optional `compactSession`. It has no `listModels`.
- The runtime bridge `ExtensionAgentBridge` (`R/server/providers/ExtensionAgentProvider.ts:59`) has `initialize`, `sendMessage`, `abort`, `destroy`, `getCapabilities` and `getAgentCapabilities`. It has no `listModels`.
- The Electron implementation reads static manifest data for capabilities (`E/main/extensions/extensionAgentBridge.ts:545-587`). It starts the backend module lazily, with a consent prompt on first use (header comment, lines 1-40).
- Five places read `contribution.models` directly and never the discovery flag: `E/main/services/ai/ipc/registerModelHandlers.ts:69`, `E/main/services/ai/enabledModelCatalog.ts:109`, `E/main/ipc/ExtensionHandlers.ts:1299`, `E/main/services/ai/resolveModelForRun.ts:21`, `E/main/services/ai/toolLoopTurnConfig.ts:30`.
- `ModelRegistry.fetchFreshModels` returns `[]` for extension providers (`R/server/ModelRegistry.ts:178-180`). The picker handlers append extension models from the registry instead.
- The validator treats `models` as optional (`packages/extension-sdk/src/manifestValidation.ts:469-486`) and never checks `modelDiscovery`.
- A different `listModels()` exists in the SDK (`extension.ts:1345`, implemented at `packages/runtime/src/extensions/ExtensionLoader.ts:1145`). It lets an extension ask the host for the host's chat models. It is not the agent-provider hook.
- No JSON manifest in this tree declares `aiAgentProviders`. Whether a marketplace extension already uses `dynamic` is unverified.

### 6.3 What the host needs to support `dynamic`

1. Add an optional `listModels(): Promise<AiAgentProviderModel[]>` to `AgentProtocol` and to the runtime and Electron bridges.
2. Call it only when the registry entry is `active` (the status union is `registered`, `pending-consent`, `active`, `denied`; `E/main/extensions/AgentProviderRegistry.ts:50-54`). A list call must never raise the consent prompt. For other states, return the saved list or the static list.
3. Add one accessor, such as `getAgentProviderModels(entry)`, that returns the detected list for `dynamic` and `contribution.models` for `static`. Replace the five direct readers.
4. Save the list per extension id and extension version (section 7). Announce a change (section 8).
5. Update the validator. Check that `modelDiscovery` is `static` or `dynamic`. Require a non-empty `models` only for `static`.

No library applies. These are SDK and host changes. Use `zod` (declared in `packages/extension-sdk/package.json:101`) if the validator needs a schema.

## 7. Saving the last good list

### 7.1 What the OpenCode cache does

- It is not a separate file. It is the key `openCodeModelCatalogCaches` inside `app-settings.json` (`E/main/utils/store.ts:298`; a legacy single slot sits at `:292`). Access goes through `getOpenCodeModelCatalogCache` and `setOpenCodeModelCatalogCache` (`store.ts:2296-2322`). It keeps at most 20 workspaces and evicts the oldest `refreshedAt` (`:2294`, `:2313-2319`).
- Shape (`R/server/providers/openCode/OpenCodeModelCatalog.ts:44-50`): `{ version, cacheKey, workspacePath, models, refreshedAt }`. The version is 2 (`:13`). It holds at most 5,000 models (`:15`).
- Runtime code cannot import Electron main. Main injects the load and save functions: `configureOpenCodeModelCatalog({ loadCache, saveCache, getCacheKey, getRetainedModelIds })` (`E/main/index.ts:2295-2312`).
- Rules it follows:
  - The cache key is binary plus auth identity (`index.ts:2299-2308`). A changed key serves the preset list, marked stale (`OpenCodeModelCatalog.ts:184-206`).
  - A list older than 24 h (`:14`) is still served, marked `stale` with reason `expired` (`:209-220`).
  - It saves only after a full successful refresh, and only if the key did not change during the refresh (`:222-259`).
  - A version mismatch discards the cache (`normalizeCache`, `:436-465`).
  - The user's selected model stays in the list even when discovery no longer reports it (`getRetainedModelIds`, `:74`, `:181-202`).
- Its validators are hand-written (`normalizeCache` `:436`, `normalizeCachedModel` `:467`, `normalizeCapabilities` `:496`, `normalizeCost` `:517`).

### 7.2 What the `app-settings` store uses

- `PrivateSettingsStore` (`E/main/utils/privateSettingsStore.ts:53-55`) extends `ElectronStore`. `electron-store` `^8.2.0` is declared at `packages/electron/package.json:95` (installed 8.2.0). It uses `conf` 10.2.0.
- `conf` writes through `atomically` (`conf/dist/source/index.js:360-385`), so a crash does not leave a half-written file. The file mode is 0600.
- `store.ts:821-823` creates it with `name: 'app-settings'` and `clearInvalidConfig: true`. A file that fails to parse is read as empty (`conf` `:287`). The wrapper retries and copies an unreadable file aside first (`privateSettingsStore.ts:40-52`, `:61-73`).
- `conf` re-reads and re-parses the whole file on every `get` (`conf` `get store()`; comment at `privateSettingsStore.ts:56-60`).
- On this Mac `app-settings.json` is 725,616 bytes (checked at 13:48; an earlier check read 725,697, because the running app rewrites the file). `conf` writes the file tab-indented (`conf` `dist/source/index.js:68`). The OpenCode key takes 692,681 bytes of it (95.5%; 35,090 of 36,216 lines): 10 workspace entries of 108 to 115 models each. The next largest key is 5,741 bytes (compact form). The file has 74 top-level keys.
- Other small stores already exist, so a dedicated store has precedent: `ai-settings` (`E/main/services/ai/AIService.ts:987`, 7,164 bytes here), `usage-history` (`E/main/services/UsageHistoryStore.ts:22`), `team-recovery` (`E/main/services/TeamRecoveryService.ts:28`) and `command-center-reviews-<key>` (`E/main/ipc/commandCenterRecap.ts:34`).
- `store.ts` uses no `schema` option. `AIService.ts:987-988` uses the `schema` option for `ai-settings`. A `conf` schema also validates on every read and throws on a bad shape (`conf` `:354`). Do not use it for a cache.

### 7.3 Pattern to follow

1. A small dedicated store through `PrivateSettingsStore`, named for example `model-catalog`. Reason: a save does not rewrite the settings file (725,616 bytes here, 95.5% of it the OpenCode list), every read parses a small file, and a bad cache cannot touch settings. The close alternative is a key in `app-settings` like OpenCode's. That works too, but each access parses the large file.
2. One record per provider: `{ version, provider, cacheKey, refreshedAt, models }`. Save the provider's own normalized records (for Claude, the `ModelInfo` subset), not the final `AIModel` rows. Rebuild the rows at read time, so code changes in labels apply to old data.
3. Cache key: binary path plus binary version, plus the login state where the provider has one (`initializationResult().claude_code_version` exists for Claude). For extension agents, add the extension id and version.
4. Rules copied from OpenCode: serve a stale list marked stale, save only after full success, drop on version mismatch, keep the user's selected model as `unavailable`, and inject load and save from main.
5. Validate on read with `zod`, in the Electron loader. `zod ^4.0.0` is declared (`packages/electron/package.json:148`). It is already used in 8 files under `E/main`. `E/main/ipc/commandCenterRecap.ts:2` and `:34-35` pairs `PrivateSettingsStore` with `zod` `parse`, which is the exact pattern. A failed parse means "no saved list". It must never throw into the picker.
6. Order of fallbacks: fresh detection, then the saved list, then the static list (Codex `FALLBACK_MODELS`, the Gemini default row, the Claude variant tables).
7. Read the store once at start and keep the list in memory. Write only when the list changes.
8. Providers must stop swallowing errors. Today `agyModels.ts:159-162` and `OpenAICodexProvider.ts:660-663` turn a failure into a short list that the registry caches. The registry's own stale-list path (`ModelRegistry.ts:154-157`) runs only on a throw.

Libraries: `electron-store` through `PrivateSettingsStore`, `zod`. No new dependency.

## 8. `ai:model-catalog-changed`

### 8.1 What triggers it today

- The channel is defined at `E/main/services/ai/modelMenuDiscovery.ts:14`. `installModelCatalogBroadcast` (`:34-46`) subscribes to `ModelRegistry.onCatalogChanged` and sends `{ provider }` to every window.
- Two production callers of `ModelRegistry.notifyCatalogChanged` exist, and both serve the deprecated `openai-codex-acp` provider:
  - `R/server/providers/OpenAICodexACPProvider.ts:431`, after a session reports a new model list.
  - `E/main/services/ai/modelMenuDiscovery.ts:39`, when the setting `ai.apiKey.openai` changes and a reported list existed.
- The provider `openai-codex-acp` is never offered (`E/main/services/ai/enabledModelCatalog.ts:52-53`). So the event almost never fires in production.
- The `antigravity-gemini-agent` call exists only in a test (`E/main/services/ai/__tests__/modelMenuDiscovery.test.ts:36`).
- `ai:getAllModels` and `ai:clearModelCache` clear the registry cache (`registerModelHandlers.ts:28`, `:95-98`). Neither sends the event.
- A finished background refresh (stale-while-revalidate, `ModelRegistry.ts:91-106`) updates the cache and sends nothing.

### 8.2 What the renderer does

- `modelCatalogListeners.ts:9-12` bumps `modelCatalogChangeAtom` (`E/renderer/store/atoms/modelCatalogAtoms.ts:8`). `App.tsx:467` wires it.
- `ModelSelector.tsx:234-240` reloads the model list in the background on any change, for any provider. It also reloads each time it opens (`:230-231`).
- `SettingsView.tsx:477-495` reloads only when the Gemini page is open and `provider === 'antigravity-gemini-agent'`. Nothing in production sends that provider, so this branch never runs.

### 8.3 What to add

1. Send the event when a detection result differs from the list in use. Compare the new list with the old list first. Otherwise every refresh would redraw the picker.
2. `notifyCatalogChanged` clears the provider cache before it notifies (`ModelRegistry.ts:366-376`, `clearCache` `:380-388`). Calling it right after a refresh would delete the list just stored. Add a second method that announces without clearing. Hand-written: about 10 lines next to `notifyCatalogChanged`.
3. Call the announce method from the Claude detector, the saved-list loader (when the saved list differs from the static list on start), Copilot's `session/new` reader, and the extension `listModels` path.
4. Keep the payload `{ provider }`. The renderer needs nothing more.

Libraries: the existing `ModelRegistry.onCatalogChanged` and `webContents.send`. No library.

## 9. Other providers (read, not probed)

| Provider | How it finds models | File:line |
|:--|:--|:--|
| Cursor | Runs `cursor-agent --list-models` (15 s timeout); text parser | `R/server/providers/CursorAgentProvider.ts:116`, `:150-183` |
| Grok Build | Runs `grok models` (10 s timeout); also reads ACP `models` | `R/server/providers/GrokBuildProvider.ts:178`, `:196`; `GrokACPProtocol.ts:247` |
| OpenAI (API) | API call | `R/server/providers/OpenAIProvider.ts:628` |
| LM Studio | Local HTTP call | `R/server/providers/LMStudioProvider.ts:861` |
| OpenAI-compatible | Configured endpoints | `R/server/providers/OpenAICompatibleProvider.ts:152` |
| OpenCode | Live `provider.list` plus the 24 h saved list | `R/server/providers/OpenCodeProvider.ts:275` |
| Claude API provider | A static `CLAUDE_MODELS` table | `R/server/providers/ClaudeProvider.ts:951` |

## 10. Library map (Rule 1)

| Part | Library or existing code | Where declared or found | Hand-written? |
|:--|:--|:--|:--|
| Claude: ask the SDK for models | `@anthropic-ai/claude-agent-sdk` `query()` and `Query.supportedModels()` | `packages/runtime/package.json:370` | No |
| Claude: idle input stream | Existing `createPersistentPromptStream()` | `sdkOptionsBuilder.ts:130` | No (reuse) |
| Claude: process tracking and shutdown | Existing `trackClaudeQueryProcess`, `CLAUDE_QUERY_EXIT_GRACE_MS` | `claudeQueryProcess.ts:5`; `mcpAppControlQuery.ts:6` | No (reuse) |
| Claude: binary path | Existing `resolveClaudeAgentCliPath` | `sdkOptionsBuilder.ts:336-356` | No (reuse) |
| Claude: map SDK rows to ids, names and `AIModel` | None exists for this mapping | - | Hand-written: domain glue between SDK `ModelInfo` and Nimbalyst ids. It is the same size as `ClaudeCodeProvider.getModels` (`:4602-4635`). |
| Claude: full-id format check | None | - | Hand-written: one format test, under 10 lines. |
| Saved list: storage | `electron-store` through `PrivateSettingsStore` | `packages/electron/package.json:95` | No |
| Saved list: atomic write | `conf` with `atomically` (inside `electron-store`) | transitive | No |
| Saved list: check on read | `zod ^4.0.0` | `packages/electron/package.json:148` (not in `packages/runtime`) | No, if the loader stays in the Electron package. Adding `zod` to `packages/runtime` needs your approval. |
| Codex: JSON-RPC | Existing `JsonRpcClient` | `jsonRpcClient.ts:53` | No (reuse) |
| Codex: response shape | `codex app-server generate-ts` or `generate-json-schema` (Codex CLI) | installed Codex | `parseCodexModelListPage` (`modelCatalog.ts:40-71`) is hand-written defensive parsing. A swap is optional and its fit is unverified. |
| Gemini: run the command | `node:child_process` `execFile` | stdlib | No |
| Gemini: parse the text | None: `agy models` prints plain text and has no JSON flag | - | Hand-written: `parseAgyModels` (`agyModels.ts:87-130`). Reason: no library parses this format. |
| Copilot: types | `@agentclientprotocol/sdk` types | `packages/runtime/package.json:369` | No |
| Copilot: check the reply | SDK schema `zNewSessionResponse` (deep import; bundler fit unverified), or the existing `recordReportedModels` | `dist/schema/zod.gen.js`; `OpenAICodexACPProvider.ts:246-263` | Choose one. The SDK schema needs a `zod` peer in `packages/runtime`. |
| Copilot: set the model | Existing logic | `CodexACPProtocol.ts:1480-1550` | No (extract and share) |
| Event | `ModelRegistry.onCatalogChanged`, `webContents.send` | `ModelRegistry.ts:360`; `modelMenuDiscovery.ts:34-46` | One new method (announce without clearing). |
| Extension `dynamic` | Extension SDK and bridge changes | repo code | No library applies. |
| Probe scripts in `/tmp/model-probe/` | `node:child_process`, `node:readline` | stdlib | Throwaway. They run outside the repo, so they do not use `JsonRpcClient`. |

### 10.1 Hand-written code that already exists (for tracker items)

I did not change any of these. File a tracker item for each one and ask the project owner before any swap adds a dependency.

- `R/server/providers/openCode/OpenCodeModelCatalog.ts:436-560`: four hand-written validators (`normalizeCache` and three helpers). Candidate: `zod`. `zod` is not declared in `packages/runtime`.
- `parseCodexModelListPage` (`modelCatalog.ts:40-71`) and `recordReportedModels` (`OpenAICodexACPProvider.ts:246-263`). Candidates: generated Codex types, and the ACP SDK's `zod` schemas.
- `CopilotACPProtocol.ts` writes its own JSON-RPC (`sendRequest`, `:163`). `CodexACPProtocol.ts` and `GrokACPProtocol.ts` use the declared `@agentclientprotocol/sdk` (`ClientSideConnection`, `ndJsonStream`). This swap is larger.
- Hand-made model data that detection replaces: `CODEX_EFFORT_CEILINGS` (`R/server/effortLevels.ts:40-55`), the `CLAUDE_CODE_*` tables (`R/modelConstants.ts:317-421`, `:463-499`) and `FALLBACK_MODELS` (`OpenAICodexProvider.ts:146-171`). Keep them as fallbacks.

## 11. Suggested order of work

1. Open the Claude identity checks and labels (section 2.2, rows 1 to 5). This is small and safe. It fixes the Mythos failure even before detection exists. Add tests first.
2. Add the Claude detector, its saved list and the static fallback (1.8, 7.3).
3. Move effort levels, names and pins of alias rows to detected data (2.2, 2.3).
4. Stop swallowing errors in the Codex and Gemini providers. Add saved lists for them (3.4, 4.6, 7.3).
5. Add the "announce without clearing" method and send the event from every detector (8.3).
6. Copilot: read and set models (5.4).
7. Extension `dynamic` (6.3).

## 12. Decisions for the lead

1. **Alias rows.** Should `claude-code:opus` follow the newest model the SDK reports, or stay pinned as today (`CLAUDE_CODE_PINNED_SDK_MODELS`)? Following the SDK keeps the label and the model in step. A saved session on `opus` would move to the new model when the alias moves. Older versions would stay selectable through the fixed rows.
2. **The `default` row.** The SDK lists `default` ("Default (recommended)"). Today it resolves to the same model as `opus`. Nimbalyst has its own default-model setting. I suggest hiding the row. What `--model default` does is untested.
3. **Open identifier check.** Accept any `claude-` id (2.6)? A typo then fails at the API.
4. **Store choice.** A small dedicated store (recommended) or a key in `app-settings` (OpenCode's way) (7.3).
5. **`zod` in `packages/runtime`.** Needed only if checks on read must live in the runtime package. Ask before adding. The Electron loader needs no new dependency.

## 13. Unverified claims

1. Copilot live behavior (CLI not installed): the `session/new` reply fields, login need, cost.
2. Whether `claude-sonnet-4-6` still works at the API (the SDK does not list it).
3. Whether the Claude list varies by account, plan or CLI version (one account, two CLI versions tested).
4. Whether managed (enterprise) `availableModels` narrows the list when `settingSources` is `[]`.
5. Cold cost of the detector in a packaged app (my cold run was 3.88 s in this dev setup).
6. The meaning of `overflow` and `supportsThinkingOff` (undeclared fields; read from data and one code comment).
7. The reason for the Gemini regex (inferred from tests and a code comment; no stated reason).
8. The SDK doc figure of 230 to 260 MB for a parked process (not measured).
9. Whether a deep import of `@agentclientprotocol/sdk/dist/schema/zod.gen.js` works in the app's bundler.
10. Whether `codex app-server generate-ts` output compiles under the repo's TypeScript settings.
11. Whether any marketplace extension already declares `modelDiscovery: 'dynamic'`.
12. What `--model default` does for the SDK `default` row.
13. The 1-hour caching of failed Codex and Gemini calls (from reading the code; not reproduced).
14. Whether the Opus 4.6 `xhigh` mismatch (2.2, effort row) causes an error at run time.
15. Whether agy rejects a saved id that it no longer lists.

## 14. What the probes touched on this Mac

I wrote only inside `/tmp/model-probe/`, plus this one Markdown file. I made no other edit in either worktree and no git write. The probes started each CLI, and each CLI wrote its own housekeeping files.

| Probe | Change seen | How I checked |
|:--|:--|:--|
| Claude (4 runs) | The folder `~/.claude/sessions` changed its modification time. A short-lived per-process file fits; which file is unverified. No transcript was written, and no `~/.claude/projects` folder exists for the probe folder. | `find -newermt`; `ls ~/.claude/projects` |
| Codex (2 runs) | Codex rewrote its own `~/.codex/models_cache.json` and refreshed `~/.codex/skills/.system`. Codex rewrote the cache again at 13:31:07, after my last Codex probe (13:20:00), so other Codex processes do this too. `auth.json` (13:01:11), `config.toml` (2026-12-19 19:50:49) and `hooks.json` (2026-12-19 04:20:33) were older than my first Codex probe (13:18:55) when I checked after the probes. A later check at 13:48 showed `models_cache.json` at 13:44:38 and `auth.json` at 13:35:56. Both times fall after my last probe, so another Codex process wrote them. I printed times only, never contents. | `stat`; `find -newermt` |
| `agy models` (1 run) | `agy` wrote its own log, cache and update-check files under `~/.gemini/antigravity-cli/`. I checked names only. | `find -newermt` |

I printed only counts, key names and yes/no results from `app-settings.json` and `ai-settings.json`. I printed nothing from `auth.json`, no key and no token. One `codex app-server` process from `/Applications/Nimbalyst.app` was already running. It is not mine.

## Sources

### Files read (repo, at `3d9a344f3`)

- Claude: `R/server/types.ts:344-400`, `:402-432`; `R/server/ModelIdentifier.ts:24`, `:70-216`; `R/modelConstants.ts:296-421`, `:428-588`; `R/modelLabels.ts:36-104`; `R/claudeCustomModels.ts:25-205`; `R/server/providers/ClaudeCodeProvider.ts:4596-4636`; `R/server/providers/ClaudeCodeCliProvider.ts:84-109`; `R/server/providers/claudeCode/sdkOptionsBuilder.ts:100-175`, `:312-360`; `R/server/providers/claudeCode/mcpAppControlQuery.ts`; `R/server/providers/claudeCode/claudeQueryProcess.ts`; `R/server/effortLevels.ts:16-195`; `R/server/ModelRegistry.ts:66-166`, `:168-215`, `:346-425`.
- Claude, Electron: `E/main/services/ai/claudeCliSpawnConfig.ts:36-66`; `claudeCliContextUsage.ts:66-108`; `claudeCodeModelReconcile.ts`; `AIService.ts:955-992`; `enabledModelCatalog.ts:20-60`, `:109`; `aiServiceUtils.ts:280-290`; `E/main/ipc/BlitzHandlers.ts:26-48`; `E/main/services/sync/mobileModelCatalog.ts:1-30`, `:85-94`; `E/renderer/utils/modelUtils.ts`; `packages/ios/NimbalystNative/Sources/Utils/ModelLabel.swift:60-100`; `docs/AI_PROVIDER_TYPES.md:10-54`.
- Codex: `R/server/protocols/codexAppServer/modelCatalog.ts`; `R/server/providers/OpenAICodexProvider.ts:146-171`, `:606-760`; `jsonRpcClient.ts`.
- Gemini: `R/server/providers/geminiAntigravity/agyModels.ts:78-171`; `R/server/agentCapabilities.ts:228`; `R/server/providers/GeminiCodingAgentProvider.ts:258-316`; `.../__tests__/nativeSession.test.ts:335-375`.
- Copilot and ACP: `R/server/providers/CopilotCLIProvider.ts:175-210`, `:290-340`; `R/server/protocols/CopilotACPProtocol.ts:163-232`; `R/server/protocols/CodexACPProtocol.ts:1480-1550`; `R/server/protocols/GrokACPProtocol.ts`; `R/server/providers/OpenAICodexACPProvider.ts:232-300`, `:430-431`.
- Extensions: `packages/extension-sdk/src/types/extension.ts:30-60`, `:160-178`, `:1325-1350`; `packages/extension-sdk/src/agents/AgentProtocol.ts`; `packages/extension-sdk/src/manifestValidation.ts:455-495`; `R/server/providers/ExtensionAgentProvider.ts:56-130`; `E/main/extensions/extensionAgentBridge.ts:1-40`, `:540-590`; `E/main/extensions/AgentProviderRegistry.ts:1-60`; `E/main/ipc/ExtensionHandlers.ts:850-900`, `:1295-1302`; `E/main/services/ai/ipc/registerModelHandlers.ts:10-100`, `:196-212`; `E/main/services/ai/resolveModelForRun.ts:17-24`; `E/main/services/ai/toolLoopTurnConfig.ts:26-33`; `packages/runtime/src/extensions/ExtensionLoader.ts:1130-1162`.
- Saved list and event: `E/main/utils/store.ts:280-300`, `:815-860`, `:2286-2325`; `E/main/utils/privateSettingsStore.ts:1-75`; `E/main/index.ts:2284-2312`; `R/server/providers/openCode/OpenCodeModelCatalog.ts:1-90`, `:184-262`, `:423-560`; `E/main/services/ai/modelMenuDiscovery.ts`; `E/renderer/store/listeners/modelCatalogListeners.ts`; `E/renderer/store/atoms/modelCatalogAtoms.ts`; `E/renderer/components/UnifiedAI/ModelSelector.tsx:225-242`; `E/renderer/components/Settings/SettingsView.tsx:470-505`; `E/main/ipc/commandCenterRecap.ts:1-60`; `packages/runtime/package.json:369-405`; `packages/electron/package.json:55`, `:76`, `:95`, `:148`.

### Files read (installed packages, in `nimbalyst-forked/node_modules`)

- `@anthropic-ai/claude-agent-sdk/sdk.d.ts` (0.3.336): lines 1556-1597, 1995, 2026-2034, 2180, 2439, 2478-2496, 2536-2546, 3050-3062, 3121, 3389, 3415, 3428, 3693, 5181-5187, 6868, 7944-8000, 10640-10654, 10801.
- `@agentclientprotocol/sdk` 0.20.0: `package.json`; `dist/schema/types.gen.d.ts` lines 2356, 3099-3130, 3955-4011, 4246-4266, 4517; `dist/schema/zod.gen.js` lines 605-612, 1680-1690, 1715-1735; `dist/acp.js` lines 1-3.
- `conf` 10.2.0 `dist/source/index.js` lines 287, 354, 360-385 and the `get store()` getter. `electron-store` 8.2.0 `package.json`.

### Commands run

- Probes (all outside the repos; outputs in `/tmp/model-probe/`):
  - `timeout 60 node /tmp/model-probe/claude-models.mjs` (runs 1 and 2).
  - The same with `PROBE_CLAUDE_BIN=$HOME/.local/bin/claude` (run 3).
  - The same with `PROBE_SETTINGS_JSON` set to an inline `modelPicker` with one option, `behavesAs` `claude-opus-4-8` (run 4).
  - `timeout 30 node /tmp/model-probe/codex-models.mjs /opt/homebrew/bin/codex`, and again with the bundled binary `nimbalyst-forked/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex`.
  - `timeout 30 agy models` (saved to `agy-models.out` and `agy-models.err`).
  - `codex app-server generate-json-schema --out /tmp/model-probe/codex-schema` (Codex 0.167.0).
  - `codex app-server --help`; `agy models --help`; `claude --help` (no model-list subcommand); `command -v copilot`.
- Counts and checks: `jq` over the probe files (rows, flags, equality, timings); `node -e` one-liners for the regex test on the `agy` output and for the thinking-off comparison; `rg -c` and `rg -l` for "mythos" (0), `supportedModels` (0), `initializationResult` (1 non-test use) and the 16 files that use the variant tables; `rg` for `modelDiscovery`, `listModels`, `notifyCatalogChanged`, `registerModelEffortLevels`, `aiAgentProviders`, `fastMode`.
- History: `git log -S'(gemini-[\w.-]+)'` on `agyModels.ts`; `git show -s f40777ab9`; `git log -S"gemini-4-neon-high"` on the test file; `git log -1` in both worktrees.
- State checks (counts, key names, sizes only): `stat` on `~/.codex/*.json`, `app-settings.json` and `ai-settings.json`; `jq` key and count tests on the two settings files; `find -newermt` over `~/.codex`, `~/.claude/sessions` and `~/.gemini`.

## Appendix A. Probe data

### A.1 Claude run 1 (header)

```json
{"sdkVersion":"0.3.336","claudeCodeVersion":"2.1.336","timingMs":{"importSdk":46,"initializationResult":3482,"supportedModelsAfterInit":0,"totalInsideScript":3539},"initModelsEqualSupportedModels":true,"messageTypesSeenWhileIdle":[],"accountSummary":{"apiProvider":"firstParty","tokenSource":null,"apiKeySource":null}}
```

`initializationResult()` returned 26 keys: `commands`, `agents`, `output_style`, `available_output_styles`, `user_output_styles_dir`, `models`, `account`, `pid`, `claude_code_version`, `current_permission_mode`, `hook_on_failure_supported`, `hooks_when_unanswered_kept`, `other_hook_ask_outranks_host`, `feedback_mode`, `analytics_disabled`, `sandbox_enabled`, `remote_control_auto_enable`, `remote_control_auto_connect_default`, `remote_control_available`, `remote_control_auto_on_by_default`, `ide_rc_auto_enable_gate`, `fast_mode_state`, `fast_mode_disabled_reason`, `session_state`, `capabilities`, `stored_login_organization_uuid`.

### A.2 Claude run 1 rows

`"effort":"low..max"` means the five levels low, medium, high, xhigh, max. Null fields are left out.

```json
{"value":"default","resolvedModel":"claude-opus-5-5","displayName":"Default (recommended)","description":"Opus 5.5 · Best for everyday, complex tasks","effort":"low..max","supportsAdaptiveThinking":true,"supportsFastMode":true,"supportsAutoMode":true,"supportsThinkingOff":false}
{"value":"opus","resolvedModel":"claude-opus-5-5","displayName":"Opus 5.5","description":"For complex work and everyday tasks","effort":"low..max","supportsAdaptiveThinking":true,"supportsFastMode":true,"supportsAutoMode":true,"supportsThinkingOff":false}
{"value":"fable","resolvedModel":"claude-fable-5-2","displayName":"Fable 5.2","description":"For your toughest challenges","effort":"low..max","supportsAdaptiveThinking":true,"supportsFastMode":true,"supportsAutoMode":true,"supportsThinkingOff":false}
{"value":"sonnet","resolvedModel":"claude-sonnet-5-5","displayName":"Sonnet 5.5","description":"Most efficient for simpler tasks","effort":"low..max","supportsAdaptiveThinking":true,"supportsAutoMode":true,"supportsThinkingOff":false}
{"value":"haiku","resolvedModel":"claude-haiku-5-5","displayName":"Haiku 5.5","description":"Fastest for quick answers","effort":"low..max","supportsAdaptiveThinking":true,"supportsAutoMode":true,"supportsThinkingOff":false}
{"value":"claude-fable-5-1","resolvedModel":"claude-fable-5-1","displayName":"Fable 5.1","description":"Most capable for your hardest and longest-running tasks","effort":"low..max","supportsAdaptiveThinking":true,"supportsAutoMode":true,"overflow":true,"supportsThinkingOff":false}
{"value":"claude-haiku-4-5-20251001","resolvedModel":"claude-haiku-4-5-20251001","displayName":"Haiku 4.5","description":"Fastest for quick answers","overflow":true,"supportsThinkingOff":true}
{"value":"claude-sonnet-5","resolvedModel":"claude-sonnet-5","displayName":"Sonnet 5","description":"Efficient for routine tasks","effort":"low..max","supportsAdaptiveThinking":true,"supportsAutoMode":true,"overflow":true,"supportsThinkingOff":true}
{"value":"claude-opus-5","resolvedModel":"claude-opus-5","displayName":"Opus 5","description":"Best for everyday, complex tasks","effort":"low..max","supportsAdaptiveThinking":true,"supportsFastMode":true,"supportsAutoMode":true,"overflow":true,"supportsThinkingOff":true}
{"value":"claude-fable-5","resolvedModel":"claude-fable-5","displayName":"Fable 5","description":"Most capable for your hardest and longest-running tasks","effort":"low..max","supportsAdaptiveThinking":true,"supportsAutoMode":true,"overflow":true,"supportsThinkingOff":false}
{"value":"claude-opus-4-8","resolvedModel":"claude-opus-4-8","displayName":"Opus 4.8","description":"Best for everyday, complex tasks","effort":"low..max","supportsAdaptiveThinking":true,"supportsFastMode":true,"supportsAutoMode":true,"overflow":true,"supportsThinkingOff":true}
{"value":"claude-opus-4-7","resolvedModel":"claude-opus-4-7","displayName":"Opus 4.7","description":"Best for everyday, complex tasks","effort":"low..max","supportsAdaptiveThinking":true,"supportsAutoMode":true,"overflow":true,"supportsThinkingOff":true}
{"value":"claude-opus-4-6","resolvedModel":"claude-opus-4-6","displayName":"Opus 4.6","description":"Best for everyday, complex tasks","effort":"low,medium,high,max","supportsAdaptiveThinking":true,"supportsAutoMode":true,"overflow":true,"supportsThinkingOff":true}
{"value":"claude-mythos-5-2","resolvedModel":"claude-mythos-5-2","displayName":"Mythos 5.2","description":"","effort":"low..max","supportsAdaptiveThinking":true,"supportsFastMode":true,"supportsAutoMode":true,"overflow":true,"supportsThinkingOff":false}
{"value":"claude-mythos-5-1","resolvedModel":"claude-mythos-5-1","displayName":"Mythos 5.1","description":"","effort":"low..max","supportsAdaptiveThinking":true,"supportsAutoMode":true,"overflow":true,"supportsThinkingOff":false}
```

### A.3 Claude run 4 (inline `modelPicker`): the extra row

```json
{"value":"Fast","resolvedModel":"Fast","displayName":"Fast Router","description":"probe row","supportsEffort":true,"supportedEffortLevels":["low","medium","high","xhigh","max"],"supportsAdaptiveThinking":true,"supportsFastMode":true,"supportsAutoMode":true,"supportsThinkingOff":true}
```

### A.4 Codex rows (Homebrew 0.167.0; the bundled 0.177.1 gave the same ids)

```json
{"id":"gpt-6.3-astra","displayName":"GPT-6.3-Astra","isDefault":true,"hidden":false,"upgrade":null,"efforts":"low/medium/high/xhigh/max/ultra","def":"medium","tiers":"priority"}
{"id":"gpt-6.2-astra","displayName":"GPT-6.2-Astra","isDefault":false,"hidden":false,"upgrade":null,"efforts":"low/medium/high/xhigh/max/ultra","def":"low","tiers":"priority"}
{"id":"gpt-6.2-sol","displayName":"GPT-6.2-Sol","isDefault":false,"hidden":false,"upgrade":null,"efforts":"low/medium/high/xhigh/max/ultra","def":"low","tiers":"priority"}
{"id":"gpt-6.1-terra","displayName":"GPT-6.1 Terra","isDefault":false,"hidden":false,"upgrade":null,"efforts":"low/medium/high/xhigh/max/ultra","def":"low","tiers":"priority"}
{"id":"gpt-6.1-sol","displayName":"GPT-6.1-Sol","isDefault":false,"hidden":false,"upgrade":null,"efforts":"low/medium/high/xhigh/max/ultra","def":"low","tiers":"priority"}
{"id":"gpt-6-astra","displayName":"GPT-6-Astra","isDefault":false,"hidden":false,"upgrade":null,"efforts":"low/medium/high/xhigh/max/ultra","def":"medium","tiers":"priority"}
{"id":"gpt-6-sol","displayName":"GPT-6-Sol","isDefault":false,"hidden":false,"upgrade":null,"efforts":"low/medium/high/xhigh/max/ultra","def":"medium","tiers":"priority"}
{"id":"gpt-6-luna","displayName":"GPT-6-Luna","isDefault":false,"hidden":false,"upgrade":null,"efforts":"low/medium/high/xhigh/max","def":"medium","tiers":"priority"}
{"id":"gpt-5.6-luna","displayName":"GPT-5.6-Luna","isDefault":false,"hidden":false,"upgrade":null,"efforts":"low/medium/high/xhigh/max","def":"medium","tiers":"priority"}
```

Entry keys of the first row: `id`, `model`, `upgrade`, `upgradeInfo`, `availabilityNux`, `displayName`, `description`, `modelSpecialty`, `hidden`, `supportedReasoningEfforts`, `defaultReasoningEffort`, `inputModalities`, `supportsPersonality`, `multiAgentVersion`, `additionalSpeedTiers`, `serviceTiers`, `defaultServiceTier`, `availableAccessPrograms`, `isDefault`.

### A.5 Probe scripts

Both scripts live in `/tmp/model-probe/`. macOS may delete that folder.

- `claude-models.mjs`: imports `query` from the forked SDK by file URL. Removes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` and `CLAUDE_CODE_OAUTH_TOKEN` from the child environment. Passes an idle input generator, `settingSources: []`, `strictMcpConfig: true`, `persistSession: false` and `cwd` `/tmp/model-probe/cwd`. Drains the output iterator. Calls `initializationResult()` and `supportedModels()`. Closes the query. Optional environment hooks: `PROBE_CLAUDE_BIN` and `PROBE_SETTINGS_JSON`. A 45 s timer stops the run.
- `codex-models.mjs`: starts `codex app-server --listen stdio://` in `/tmp/model-probe/cwd`. Speaks newline-delimited JSON-RPC (`node:child_process`, `node:readline`). Sends `initialize`, the `initialized` notice and `model/list` pages (up to 10). Prints model fields and key names only. A 25 s timer stops the run.

---

## Part B. External sources and prior art (provider APIs, ACP, other tools)

Research date: 2026-12-20.

Question: each Nimbalyst provider should find its own models. How do the provider APIs list models, and how do other multi-provider coding tools do it?

### How to read this file

- A tag in square brackets, such as [ANT-LIST], points to the Sources list at the end. Each source has a title and a URL.
- "Unverified" means that no primary source says it. I mark every such claim.
- "Chat model" means a model that reads text and answers in text. The Nimbalyst picker needs these.
- Every count in this file comes from a command that I ran on 2026-12-20, on files that I downloaded that day.
- On 2026-12-20 I checked every quote, count, file path and licence in this file against its source. For web pages I read the plain-text copy that the site serves. For code I read the file at the pinned commit.
- Search order: the Onyx knowledge base first (it holds an older copy of one Anthropic page), then the web, then the source code of the tools.

### Quick view

| Source | Can the list tell chat models from other models? | Can the list tell retired, hidden or replaced models? | Date or "new" signal |
| --- | --- | --- | --- |
| Anthropic `GET /v1/models` | No type field. `capabilities` lists features only. | Yes. `lifecycle`. The default list hides `retired` models. | `created_at`. It can hold an epoch placeholder. |
| OpenAI `GET /v1/models` | No. Five fields, none gives a type. | Partly. `shutdown_date`, which is often null. | `created` (Unix seconds). |
| Claude Agent SDK `supportedModels()` | No type field. The errors page says the list holds the models you can switch to. | No lifecycle or hidden field. | None. |
| Codex `model/list` | `inputModalities` gives text, image, audio. No type field. | Yes. `hidden` (hidden models are off by default), `upgrade`, `upgradeInfo.retirementAt`. | `availabilityNux`, a notice for a model that becomes accessible. |
| ACP `configOptions`, category `model` | The agent lists the values the user can pick. | Not defined. | None. A `config_option_update` notification reports changes. |

### 1. Anthropic API: GET /v1/models

Sources: [ANT-LIST], [ANT-BETA], [ANT-GET], [ANT-VER], [ANT-TS].

#### Request

- URL: `GET https://api.anthropic.com/v1/models`. The docs example sends `anthropic-version: 2026-10-21` and `Authorization: Bearer $ANTHROPIC_API_KEY` [ANT-LIST].
- Optional header `anthropic-workspace-id`. The docs say: "Only needed for credentials that can act on more than one Workspace." [ANT-LIST]
- Order: "More recently released models are listed first." [ANT-LIST]

| Query parameter | Meaning [ANT-LIST] |
| --- | --- |
| `limit` | Items per page. Default 20. Range 1 to 1000. |
| `after_id` | Cursor. Returns the page after this ID. |
| `before_id` | Cursor. Returns the page before this ID. |
| `lifecycle[]` | Filter. Up to 3 values from `active`, `deprecated`, `retired`. |

#### Default lifecycle filter

The docs say: "When omitted, the list contains the `active` and `deprecated` models; `retired` models appear only when `retired` is requested explicitly." [ANT-LIST]

#### Paging

The API uses cursor paging. The reply has `data`, `first_id`, `last_id` and `has_more`. The docs say `last_id` "Can be used as the `after_id` for the next page." [ANT-LIST]

The official TypeScript SDK hides the paging. `client.models.list()` returns a `Page<ModelInfo>`, and a `for await` loop "Automatically fetches more pages as needed" [ANT-TS]. The npm package `@anthropic-ai/sdk` has the Apache-2.0 licence [NPM].

#### The model object: 11 fields

| Field | Type | What the docs say [ANT-LIST] |
| --- | --- | --- |
| `type` | `"model"` | "For Models, this is always "model"." |
| `id` | string | "Unique model identifier." |
| `display_name` | string | "A human-readable name for the model." |
| `created_at` | string, RFC 3339 | Release time. "May be set to an epoch value if the release date is unknown." |
| `lifecycle` | `active`, `deprecated`, `retired` | `active`: "available for use, open to new adopters, and not scheduled for retirement." `deprecated`: "remains callable for organizations with existing access, but is headed for retirement and closed to new adopters." `retired`: "no longer available for use; inference requests naming it fail." |
| `deprecated_at` | string or null | "Populated for `deprecated` and `retired` models; `null` while the model is `active`." |
| `retires_at` | string or null | Scheduled retirement. "A past date on a `deprecated` model means retirement is overdue, not that it has occurred: `lifecycle` is the retirement signal." |
| `line` | `haiku`, `sonnet`, `opus`, `fable`, `mythos`, or null | Model family. "More lines may be added." Also: "do not infer a line from the `id`." |
| `max_input_tokens` | number or null | Largest input window. |
| `max_tokens` | number or null | Largest value for the `max_tokens` request field. |
| `capabilities` | object or null | "Object mapping capability names to their support details. Keys are always present for all known capabilities." |

The `capabilities` object has 11 keys on the live page: `async_tools`, `batch`, `citations`, `code_execution`, `context_management`, `effort`, `image_input`, `pdf_input`, `server_tools`, `structured_outputs` and `thinking`. Most leaves look like `{ "supported": true }`. A few nested keys can be null, such as `effort.xhigh` and the three `context_management` strategies [ANT-LIST].

The beta page [ANT-BETA] adds the `anthropic-beta` header, a field `allowed_fallback_models` (array of strings or null) and a capability `compaction`.

#### How a client tells models apart

- **Retired models.** Read `lifecycle`. Do not use `retires_at` alone [ANT-LIST].
- **Chat-capable models.** No field says "chat". `capabilities` lists features, not model type [ANT-LIST]. The docs do not say that every entry is a Claude message model (unverified).
- **Null fields.** `capabilities`, `max_input_tokens`, `max_tokens` and `line` can be null. The docs do not say when (unverified). Zed drops any entry with a null `max_input_tokens` or `max_tokens` and logs it [ZED].
- **Alias lookup.** `GET /v1/models/{model_id}` takes a "Model identifier or alias". The docs say it can "resolve a model alias to a model ID" [ANT-GET].
- **Version changes.** The version history lists no Models API change for 2026-10-21. It says Anthropic may "Add additional values to the output" and "Add new variants to enum-like output values (for example, streaming event types)". A client must ignore unknown fields and unknown enum values [ANT-VER].
- **"New" signal.** `created_at` is weak. The docs allow an epoch value when the date is unknown [ANT-LIST].

Onyx note: the Onyx copy of this page (title "List Models - Claude API Reference", `https://platform.claude.com/docs/en/api/http/models/list`) names 10 capability keys. The live page names 11, because it adds `async_tools`.

### 2. OpenAI API: GET /v1/models

Sources: [OAI-LIST], [OAI-SPEC], [OAI-GUIDE], [OAI-MODELS], [OAI-ALL], [OAI-PAGE], [OAI-TS].

#### Fields of a model object

The OpenAPI file (version 2.3.0) and the API reference agree [OAI-LIST][OAI-SPEC]:

| Field | Type | Required | What the docs say |
| --- | --- | --- | --- |
| `id` | string | yes | "The model identifier, which can be referenced in the API endpoints." |
| `object` | string | yes | "The object type, which is always "model"." |
| `created` | integer (Unix seconds) | yes | "The Unix timestamp (in seconds) when the model was created." |
| `owned_by` | string | yes | "The organization that owns the model." |
| `shutdown_date` | date or null | no | "The date when the model will shut down, or null if not announced." |

The reply is `{ "object": "list", "data": [ ... ] }`. The operation `listModels` has no query parameters and no paging fields. Its text reads: "Lists the currently available models, and provides basic information about each one such as the owner and availability." A key without permission gets a 403 reply: "The API credential does not have permission to list models." [OAI-SPEC]

The docs example shows three different models with the same `created` value (1686935002) [OAI-LIST]. This is example data. Still, do not rely on `created` for "new" without a test.

#### Does any field tell chat models from other models?

No. I checked the schema and the reference page [OAI-LIST][OAI-SPEC].

- `object` has the same value for every entry. It names the record type, not a model category.
- `owned_by` names the owner, not the model type.
- `shutdown_date` is only a date.
- The `id` string is the only thing a client can read for hints. OpenAI documents no naming rule for IDs (unverified: I found none).

Whether the list returns embedding, audio, image or moderation models at all is unverified. OpenAI's docs do not say. Other tools assume it does. The OpenCode spec shows a sample gateway list that holds `text-embedding-3-small`, and its Portkey plugin uses a name filter ("`embed|rerank|tts|...`") [OC-SPEC].

#### What OpenAI's docs say about choosing a model

- The Model selection guide offers a picker on the web page: "Choose a task and a priority to see a suggested model and reasoning effort." It links to the API model catalog. It does not mention `GET /v1/models` [OAI-GUIDE].
- The Models page has "Featured models" and "Browse our full catalog of models". It does not mention the list endpoint [OAI-MODELS].
- The "All models" page groups models under headings such as "Flagship models", "Image", "Realtime & audio", "Embedding models" and "Deprecated models". For example, "Embedding models" reads "Models for embedding text into vector representations." [OAI-ALL] This grouping exists only in the web docs. The API list has no field for it.
- Each model page has an "Endpoints" table. For `gpt-6.3-astra` the table marks Chat Completions, Responses and Batch as "Supported" and nine other endpoints as "Not supported". The page also lists input and output modalities [OAI-PAGE]. The API list has no such table.
- The official TypeScript SDK exposes the call as `client.models.list()`, which returns a `Page<Model>` [OAI-TS]. The npm package `openai` has the Apache-2.0 licence [NPM].

#### Other list APIs, for comparison

| API | Fields and filters that help | Source |
| --- | --- | --- |
| Google Gemini `GET /v1beta/models` | `supportedGenerationMethods`: "The model's supported generation methods", such as `generateContent`. Also `inputTokenLimit`, `outputTokenLimit`, `thinking` (boolean: "Whether the model supports thinking."), `displayName`, `baseModelId`, `version`. Paging: `pageSize` and `pageToken`. "If unspecified, 50 models will be returned per page. This method returns at most 1000 models per page, even if you pass a larger page_size." Google's own sample code keeps the models that support `generateContent` and, in a second loop, the models that support `embedContent`. | [GEM-MODELS][GEM-LIST] |
| OpenRouter `GET /api/v1/models` | Each model has `architecture.input_modalities`, `architecture.output_modalities`, `supported_parameters` (contains `tools` when the model supports tools), `context_length`, `pricing`, `created`, `expiration_date`. Filters: `output_modalities` (values text, image, embeddings, audio, video, rerank, decisions, speech, transcription, or "all"; "Defaults to "text""), `input_modalities`, `supported_parameters`, `endpoints` ("Filter models by the request API paths they serve"), `q`, `limit` ("max 1000") and `offset`. | [OR-MODELS] |
| Ollama `GET /api/tags`, then `POST /api/show` | `/api/tags` returns `models[]` with `name`, `model`, `modified_at`, `size`, `digest`, `details`. `/api/show` returns `capabilities`. The docs sample shows `["completion", "vision"]`, and the create docs name `decision`. Other values (`tools`, `thinking`, `embedding`) are unverified in the docs. Zed reads `tools`, `vision` and `thinking`. Continue checks `embedding` [ZED][CONT]. | [OLL-API] |
| GitHub Copilot chat API `/models` | I found no GitHub document for this endpoint (unverified). Zed's code reads `capabilities.type` (`chat`), `model_picker_enabled` and `policy.state`. | [ZED] |

### 3. Claude Agent SDK (TypeScript)

Sources: [SDK-TS], [CC-ERR], [ACP-KM], [ACP-GWM].

#### supportedModels()

- Signature on the `Query` object: `supportedModels(): Promise<ModelInfo[]>`. The method table says "Returns available models with display info" [SDK-TS].
- The same list is in `initializationResult()`, in the field `models: ModelInfo[]` of `SDKControlInitializeResponse` [SDK-TS].
- The `ModelInfo` type in the docs [SDK-TS]:

```typescript
type ModelInfo = {
  value: string;
  resolvedModel?: string;
  displayName: string;
  description: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: ("low" | "medium" | "high" | "xhigh" | "max")[];
  supportsAdaptiveThinking?: boolean;
  supportsFastMode?: boolean;
  supportsAutoMode?: boolean;
};
```

| Field | What the docs say [SDK-TS] |
| --- | --- |
| `value` | "Model identifier to pass in API calls". It can be an alias such as `sonnet`. |
| `resolvedModel` | "The model ID that this entry's `value` resolves to, such as `claude-sonnet-5-5` for the `sonnet` alias entry." Needs Claude Code v2.1.197 or later. |
| `displayName`, `description` | "Human-readable display name" and "Description of the model's capabilities". |
| `supportsEffort`, `supportedEffortLevels` | Whether the model supports effort levels, and which levels it accepts. |
| `supportsAdaptiveThinking` | "Whether this model supports adaptive thinking, where Claude decides when and how much to think". |
| `supportsFastMode`, `supportsAutoMode` | Fast mode and auto mode support. |

The type has no date field, no lifecycle field and no hidden flag [SDK-TS].

#### setModel()

- Signature: `setModel(model?: string): Promise<void>`. The docs say: "Changes the model (only available in streaming input mode). Passing `undefined` or the string "default" resets to Claude Code's default model." A session in `auto` mode changes to `default` mode if the new model does not support auto mode [SDK-TS].
- `applyFlagSettings({ model })` also switches the model. A switch during a turn takes effect after the current response: "the response Claude is already generating finishes on the old model" [SDK-TS].
- The `model` option takes a "Claude model alias or full model name" [SDK-TS].

#### Errors when a model is not available

The error reference describes these failures. In every case the session keeps its old model [CC-ERR].

| Situation | Message in the docs | Notes |
| --- | --- | --- |
| The string cannot be a model ID, such as a display name or an empty string | `Model "Sonnet5" is not a recognized model id. Did you mean 'claude-sonnet-5'?` | Claude Code "refused the switch without sending a request". Before v2.1.200, Claude Code saved the string and failed on the next request. |
| The name looks valid, but Claude Code cannot confirm that the model exists | `Model 'claude-opus-9' not found` | "In the Agent SDK, `setModel()` fails with this message and the session keeps running on its previous model. In the TypeScript SDK, call `supportedModels()` to list the models you can switch to." |
| The API gave no answer within 15 seconds | `Couldn't confirm model "claude-sonnet-5" with the API. Try again, or run /model to see available models.` | The session keeps its current model. |
| The API refused the check, for example a rate limit | `API error: 429 <the server's explanation> · model not changed` | The session keeps its current model. |

During a run, an assistant message can carry the error value `model_not_found`: "the selected model doesn't exist or isn't available to your account or deployment" [SDK-TS]. The errors page says to "handle the structured `model_not_found` error to surface your own retry or model picker" [CC-ERR].

Unverified: the docs name no error class or error code for `setModel()`. They say only that it "fails with this message". They do not say what happens when a client calls `setModel()` outside streaming input mode.

#### A reuse example: the claude-agent-acp adapter

- The adapter keeps no model list. The header of its `known-models.ts` says: "The models that Claude Code knows, as Claude Code itself tells them at run time. The adapter has no list of its own." It starts Claude Code with a probe, reads the model rows of the `initialize` answer and closes it. A retired model gets no row. An unknown model gets its own ID as its name. The probe has a 30 second timeout, and the adapter keeps an in-memory cache of probe results. The project has the Apache-2.0 licence [ACP-KM].
- For a gateway, the adapter also lists the gateway's models (`GET /v1/models`, or the Bedrock list). It then offers only the SDK models that the gateway listed. A failed listing fails the `providers/set` call [ACP-GWM].

### 4. Codex app-server: model/list

Sources: [CDX-DOC], [CDX-MODEL], [CDX-CORE], [CDX-MGR], [CDX-COMMON]. The code is the `main` branch of `openai/codex` at commit ad29dc197a (2026-12-20). The licence is Apache-2.0.

#### Request

The method name is `model/list` [CDX-COMMON]. The parameters (`ModelListParams`) [CDX-MODEL]:

| Parameter | Meaning (code comment) |
| --- | --- |
| `modelProvider` | "List models for this configured provider instead of the app-server default." |
| `cursor` | "Opaque pagination cursor returned by a previous call." |
| `limit` | "Optional page size; defaults to a reasonable server-side value." |
| `includeHidden` | "When true, include models that are hidden from the default picker list." |

The docs example: `{ "method": "model/list", "id": 6, "params": { "limit": 20, "includeHidden": false } }` [CDX-DOC].

#### Response

`ModelListResponse` has `data: Model[]` and `nextCursor`. The code says: "If None, there are no more items to return." [CDX-MODEL]

#### Fields of a model entry [CDX-MODEL]

| Field | Meaning |
| --- | --- |
| `id`, `model` | Two string names for the model. |
| `displayName`, `description` | Text for the picker. |
| `hidden` | `true` when the model is hidden from the default picker list. The docs: "By default, `model/list` returns picker-visible models only." [CDX-DOC] |
| `isDefault` | `true` for the recommended default. The code comment says only one model should be the default. |
| `upgrade` | Optional ID of a recommended newer model: "optional recommended upgrade model id for migration prompts in clients" [CDX-DOC]. |
| `upgradeInfo` | Optional detail: `model`, `upgradeCopy`, `modelLink`, `migrationMarkdown`, and `retirementAt` ("Informational Unix timestamp ... scheduled retirement, if known"). |
| `supportedReasoningEfforts`, `defaultReasoningEffort` | Effort choices and the suggested default. |
| `inputModalities` | `text`, `image`, `audio` [CDX-CORE]. The docs: "When `inputModalities` is missing (older model catalogs), treat it as `["text", "image"]` for backward compatibility." [CDX-DOC] |
| `availabilityNux` | `{ message }`. The core type comment says: "Availability NUX shown when this preset becomes accessible to the user." [CDX-CORE] This is the closest signal of a newly available model in any API that I read. |
| `serviceTiers`, `defaultServiceTier`, `additionalSpeedTiers` | Speed tiers. `additionalSpeedTiers` is deprecated. |
| `availableAccessPrograms`, `modelSpecialty`, `multiAgentVersion` | Extra catalog data. |
| `supportsPersonality` | Deprecated. Always `false`. |

`ReasoningEffort` has the values `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `persistent`, and a `Custom(String)` case for "A model-defined effort value that this client does not know yet." [CDX-CORE]

The docs say: "Available models, reasoning efforts, and defaults depend on the client and account; use the returned values rather than hard-coding this example." They also say: "Set `includeHidden: true` if you need the full list and want to filter on the client side using `hidden`." [CDX-DOC] An unknown `modelProvider` returns the JSON-RPC error -32600 with `data.type` set to `modelProviderNotConfigured` [CDX-DOC].

#### How Codex keeps its own catalog [CDX-MGR]

- The crate `models-manager` holds a bundled `models.json` (738,512 bytes).
- It writes a cache file `models_cache.json`. The cache time is 300 seconds (`DEFAULT_MODEL_CACHE_TTL`). A cache entry records `fetched_at`, `etag`, `client_version` and an `identity` ("Opaque provider and auth identity").
- The manager does not reuse a cached catalog when the identity is unavailable: "Return `None` when identity is unavailable; cached catalog reuse is then disabled."
- A refresh strategy has four modes: `InMemory`, `Online`, `Offline` and `OnlineIfUncached`.
- A model that is not in the catalog can still run. The code says: "Recover settings for a requested model without adding it to the provider's picker." For an unknown ChatGPT model it logs "Unknown ChatGPT model. Using the bundled default's metadata."

### 5. Agent Client Protocol (ACP): how an agent reports its models

Sources: [ACP-CFG], [ACP-UPD], [ACP-SCH], [CPL-LOG], [CPL-ACP], [CPL-GHB]. The protocol files are at commit 0514d64fa2 (schema v1.39.0, 2026-12-16).

#### Short answer

The old design is gone. The `models` field in the `session/new` reply (with `availableModels` and `currentModelId`) and the method `session/set_model` never became stable. The ACP project removed them on June 1, 2026. The update entry says: "The never-stabilized `session/set_model` API and related session model response fields have been removed from the protocol artifacts. Agents should continue to expose model selection through Session Config Options." [ACP-UPD]

I searched the v1 stable schema, the v1 unstable schema, the v2 schema and the v2 unstable schema. None has `set_model`, `SessionModelState`, `availableModels` or `currentModelId` [ACP-SCH].

#### The current design

| Item | Detail | Status |
| --- | --- | --- |
| `configOptions` in the `session/new` reply | A list of options. A model selector is an option with `"category": "model"`, a `currentValue` and `options` (each has `value`, `name`, optional `description`). | Stable. Both the v1 and the v2 `NewSessionResponse` have `configOptions` [ACP-SCH][ACP-CFG]. |
| Change the model | `session/set_config_option` with the `id` of the option and a value from its list. "The Agent MUST respond with the complete list of all configuration options and their current values". | Stable. `meta.json` lists it [ACP-CFG][ACP-SCH]. |
| Updates from the agent | A `config_option_update` notification with the complete state. One listed reason: "Falling back to a different model due to rate limits or errors". | Stable [ACP-CFG]. |
| `session/options` | Returns the options a session would start with, without creating or resuming a session. The agent must advertise `sessionCapabilities.options`. | The RFD moved to Completed on December 15, 2026. Schema v1.39.0 (2026-12-16) lists "stabilize session options". The v1 `SessionCapabilities` has `options` [ACP-UPD][ACP-SCH]. |
| Categories | `mode`, `model`, `model_config`, `speed`, `thought_level`, or a custom name that starts with `_`. | Stable. `model_config` became stable in v1.16.0 (2026-06-24) [ACP-SCH]. |

Cautions from the spec [ACP-CFG]:

- "Categories are for UX purposes only and MUST NOT be required for correctness. Clients MUST handle missing or unknown categories gracefully." A client cannot rely on `"category": "model"` being present.
- "Session Config Options supersede the older Session Modes API."
- "Clients SHOULD NOT call `session/options` on a timer, because such an Agent can start a process for each call." The spec says an agent that learns its options from a subprocess "MAY start that process to answer `session/options`".

#### Does GitHub Copilot CLI in ACP mode send it?

The GitHub docs page for the ACP server says nothing about models. It says ACP support "is in public preview and subject to change" [CPL-ACP]. The start command is `copilot --acp --stdio` [CPL-ACP]. The GitHub announcement of 2026-01-28 also says nothing about models [CPL-GHB]. The `github/copilot-cli` changelog shows [CPL-LOG]:

| Version and date | Entry |
| --- | --- |
| 0.0.403 (2026-02-04) | "ACP model info includes usage multiplier and enablement status" |
| 0.0.421 (2026-03-03) | "ACP clients can configure reasoning effort via session config options" |
| 1.0.37 (2026-04-27) | "ACP model config options now include description and metadata for clients using the configOptions API" |
| 1.0.48 (2026-05-14) | "ACP clients receive updated config options when the active model is changed" |
| 1.0.116 (2026-11-25) | "Choose the context size for supported models in ACP-compatible editors without changing your saved defaults." |

Verified: Copilot CLI sends model choices as ACP config options (the current design).
Unverified: whether it ever sent the old `models` field, `availableModels`, `currentModelId` or `session/set_model`. The changelog never uses those words. The 2026-02-04 entry says "model info" but names no field.
Unverified: whether it advertises `sessionCapabilities.options`, so that `session/options` works.
The Copilot CLI is closed source (its licence is "SEE LICENSE IN LICENSE.md" on npm [NPM]). I did not take the program apart.

### 6. Prior art

I read the code and docs of each tool at the commit listed in the Sources. I searched the picker files that I downloaded for OpenCode, Zed and Cline, and I found no "New" tag in any of them. I did not search Continue's screen code. LiteLLM has no picker.

#### OpenCode (models.dev database)

- **Where the list comes from.** OpenCode loads a catalog from models.dev (default host `https://models.opencode.ai`). For direct providers such as Anthropic and OpenAI, the list comes from this catalog, not from the provider's own `/models` call. The spec lists the merge of the two as a non-goal: "Reconciling models.dev providers (OpenAI, Zen, OpenRouter) with their own `/models` (#40524's broader half)." [OC-SPEC] Gateways read their own list: `discovery: { format }` with `openai`, `openrouter` or `litellm`. Ollama, LM Studio and vLLM keep their own local discovery [OC-SPEC].
- **How non-chat models are dropped.** The catalog gives each model a `type`. The code says: "Only chat models are offered for sessions" [OC-MDEV]. A plain gateway list has only IDs, so OpenCode looks each ID up in models.dev. The spec says: "dropped when the gateway's `mode` or the match's `type` says so. With neither, kept". Users hide the rest with `disabled: true` [OC-SPEC]. For Ollama, OpenCode "only adds models whose Ollama metadata includes the `completion` capability" [OC-DOCS]. The picker also skips `deprecated` models [OC-TUI].
- **Caching.** The catalog loads in this order: a local file, a pending refresh, the key-value cache, the bundled snapshot, then the network. A background task repeats every 5 minutes. It sends the ETag in `If-None-Match`, waits at most 10 seconds, retries twice, skips an unchanged body and ignores an empty catalog [OC-MDEV]. Gateway lists use a shared cache with a 10 minute refresh, a 15 second timeout and 3 retries. The cache key is a fingerprint of provider, URL, credentials and headers [OC-SPEC].
- **Offline.** The bundled snapshot is "the boot-time floor for the catalog when no cache entry exists and fetching is disabled or unavailable; live fetch still refreshes on top." [OC-SNAP] The variable `OPENCODE_DISABLE_MODELS_FETCH` turns the fetch off [OC-DOCS]. When a gateway fails, "The last list stays." [OC-SPEC]
- **How a new model appears.** A model must first reach models.dev, which is community-contributed and takes each model by pull request [MDEV]. It then appears at the next 5 minute refresh [OC-MDEV]. For a gateway, the spec says: "Appears within 10 minutes, at the next sign-in or config change, or on `opencode models --refresh`." [OC-SPEC] The server owns the model order: "preferred free models first when signed out, newest first otherwise" [OC-TUI]. So a new model rises to the top. The picker marks "Free" and favorites, not "New" [OC-TUI].

#### Zed

Zed's crates that I read declare the licence `GPL-3.0-or-later` in their `Cargo.toml` files [ZED]. Read them for ideas. Do not copy code.

- **Where the list comes from.** Each provider has its own method. Anthropic: one call `GET {api_url}/v1/models?limit=1000`, with no paging loop. The code comment says: "Models reported by Anthropic's `/v1/models` endpoint are the primary source. The list will be empty until authentication has succeeded and the first fetch completes." User `available_models` in settings add models or override fetched ones. Google pages through `v1beta/models` with `pageSize=1000`. OpenRouter calls `{api_url}/models/user`. Ollama calls `/api/tags` and then `/api/show`. OpenAI, Mistral and xAI use a list built into Zed (`Model::iter()`) plus settings entries [ZED].
- **How non-chat models are dropped.** Anthropic: Zed drops any entry with a null `max_input_tokens` or `max_tokens`, and logs "Filtering out Anthropic model ... because the API returned null". Google: Zed keeps only models whose `supportedGenerationMethods` has `generateContent`, plus name rules. `is_excluded_model` skips an ID that has a segment such as `latest`, `image`, `tts`, `audio`, `live`, `transcribe`, `computer`, `robotics`, `omni` or `embedding`. Copilot: Zed keeps `capabilities.type == "chat"`, a policy state of `enabled` and `model_picker_enabled`. OpenRouter: Zed sets `supports_tools` from `supported_parameters` [ZED].
- **A listed model can fail.** A code comment in the Copilot code says: "Copilot Free lists every model with `model_picker_enabled: false`, and rejects requests for all of them except the default chat model, even ones whose policy is `enabled`. So when no usable model is marked for the picker, only the default model is offered." [ZED] This is a real case where a list of every model includes models that do not work.
- **Caching.** The Anthropic, Google and OpenRouter lists stay in memory. A separate disk cache (`model_catalog_cache.rs`) serves the OpenCode provider, the only provider that uses it in the files that I read. It keeps data fresh for 5 minutes, refreshes every 1 hour, waits 15 seconds at most and limits the reply to 8 MiB. The file header says it keeps "a copy of each on disk, so that a provider has its models before the network answers." [ZED]
- **Offline.** A live provider shows no fetched models until the first fetch ends. Built-in lists and settings entries still show [ZED].
- **How a new model appears.** A live provider shows it after the next fetch. The fetch runs at start-up and when the key or URL changes. A built-in list (OpenAI, Mistral, xAI) needs a Zed release or a settings entry [ZED].

#### Cline

- **Where the list comes from.** Cline resolves model lists through an SDK catalog. A code comment says it uses "the models.dev-backed catalog (bundled + live refresh)". This now covers the OpenRouter list, which Cline once fetched from OpenRouter directly. The catalog README says most built-in data "comes from models.dev", and that the model generation scripts write it to `catalog.generated.ts`, a generated file that the repo keeps checked in [CLINE].
- **How non-chat models are dropped.** `isChatCompatibleModel` keeps a model when its `operation` is missing or `language` and its modalities accept and produce text. The code says: "Missing operation and modality metadata remain chat-compatible for backwards compatibility, while any explicitly non-language operation is excluded even when its modalities are absent." The README says: "Chat model pickers must exclude utility models that do not accept and produce text." [CLINE]
- **Caching.** The VS Code host loads the latest catalog at start (`loadLatestOnInit: true`) and does not fail on errors (`failOnError: false`). It keeps results in memory for 5 minutes, per provider and per config fingerprint [CLINE].
- **Offline.** The bundled catalog still works. The server-curated "recommended" list has a built-in fallback and a 1 hour cache. The generator needs both upstream sources to succeed: "Generation requires both upstream sources to succeed so an outage cannot replace the bundled catalogs with partial data." [CLINE]
- **How a new model appears.** It appears when the generated catalog or the live refresh includes it. The featured cards show a label from the server's first `tag` (upper case), or `RECOMMENDED` or `FREE`. I found no client-side "New" detection [CLINE].

#### Continue

- **Where the list comes from.** `core/llm/fetchModels.ts` fetches live lists for the add-model screen. Anthropic: `/v1/models?limit=100` (one page). Gemini: `/v1beta/models`. OpenRouter: `/api/v1/models`. Ollama: Continue reads the HTML of `https://ollama.com/library` and parses it. Other providers: `listModels()`, which reads `data[].id` from `/models` (IDs only). A config entry with `model: AUTODETECT` calls `listModels()` when the config loads. It adds one entry per ID, titled with the ID and marked `isFromAutoDetect` [CONT].
- **How non-chat models are dropped.** Gemini: Continue needs `generateContent`, rejects `embedContent`, `predict`, `predictLongRunning` and `bidiGenerateContent`, drops IDs with `tts`, `image`, `robotics` or `computer-use`, and applies a few name rules. OpenRouter: it sets `supportsTools` from `supported_parameters`. Ollama: it skips models tagged `vision`, `audio` or `embedding`. Anthropic and the generic path: no filter [CONT].
- **Caching and offline.** I saw no cache in these files (unverified elsewhere). Ollama and OpenRouter return an empty list after logging an error. A failed AUTODETECT logs "Error listing models" and adds nothing [CONT].
- **How a new model appears.** `AUTODETECT` adds it at the next config load. I found no "New" tag in the files that I read [CONT].

#### LiteLLM (model cost and capability map)

- **Where the list comes from.** One JSON file, `model_prices_and_context_window.json`, in the LiteLLM repo. On 2026-12-20 it held 7,635 keys: 7,634 model rows plus one `sample_spec` row. LiteLLM does not list models for a picker. It looks up facts about a model by ID [LITE].
- **How non-chat models are dropped.** Each row has a `mode`. Counts on 2026-12-20: `chat` 4,783; `image_generation` 1,134; `video_generation` 556; `responses` 245; `embedding` 174; `audio_transcription` 157; `audio_speech` 94; `realtime` 76; `decisions` 74; `image_edit` 44; `rerank` 42; `completion` 33; `search` 28; `ocr` 25; `moderation` 4; `extraction` 2; `guardrail` 1; `vector_store` 1; and 161 rows with no `mode`. Rows also hold token limits, prices, `supports_*` flags and a `deprecation_date` (on 1,541 rows) [LITE].
- **Caching and offline.** The Python package bundles a backup copy (`model_prices_and_context_window_backup.json`). At import, a background thread fetches the newest file from `raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json` (override: `LITELLM_MODEL_COST_MAP_URL`). The fetch checks a minimum model count and a maximum shrink ratio. After a failed reload the log reads "Keeping the currently loaded map." `LITELLM_LOCAL_MODEL_COST_MAP=True`, or offline mode, turns the remote map off [LITE].
- **How a new model appears.** The data grows when someone edits the JSON file in the LiteLLM repo. A model that the file does not list makes `get_model_info` raise `ModelNotMappedError` with the text: "This model isn't mapped yet. model=..., custom_llm_provider=.... Add it here - https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json." Whether calls still work for an unmapped model is unverified here [LITE].
- **Licence.** MIT, except the files under `litellm/enterprise/`, which have their own licence [LITE].

#### Also relevant: Claude Code and Codex themselves

- Claude Code can fill its `/model` picker from a gateway's `GET /v1/models?limit=1000`. This is off by default, "so that gateways backed by a shared API key don't surface every model the key can access to every user". The default timeout is 3 seconds, and a redirect counts as a failure. Claude Code reads `id`, `display_name` and `description`. It keeps an entry when the `id` contains `claude` or `anthropic` (case-insensitive). It saves the result to `~/.claude/cache/gateway-models.json` and refreshes on each start. If the request fails, the picker falls back to "the cached list from the previous startup or to the built-in model list" [CC-GW].
- Codex uses a bundled catalog, a 300 second cache and an ETag, as section 4 shows [CDX-MGR].

#### Reusable options (not decided)

Each item is an option for the design. I do not suggest a new dependency as decided. Check the options against Nimbalyst's own `package.json`, which this research did not read.

| Option | What it holds | Licence | Who uses it |
| --- | --- | --- | --- |
| models.dev v1, `https://models.dev/api.json` (repo `anomalyco/models.dev`) | On 2026-12-20: 330 providers and 10,371 models. Per model: `id`, `name`, `family`, `release_date`, `last_updated`, `modalities`, `limit`, `cost`, `tool_call`, `reasoning`, `open_weights`, optional `status` and `type`. `status`: `deprecated` 568, `beta` 154, `alpha` 1. `type` appears on 421 models: `image` 169, `embedding` 79, `video` 67, `transcription` 41, `speech` 33, `reranking` 14, `chat` 9, `realtime` 9. The other 9,950 models have no `type`. [MDEV] | MIT | OpenCode, Cline |
| models.dev experimental v2, `https://models.dev/experimental/v2.0/api.json` | On 2026-12-20: 334 providers and 11,592 models. Every model has a `type`: `chat` 10,002; `embedding` 292; `image` 411; `video` 268; `speech` 185; `decision` 176; `transcription` 154; `realtime` 49; `reranking` 39; `audio` 13; `extraction` 3. The README calls it "Experimental v2" [MDEV]. | MIT | OpenCode |
| LiteLLM `model_prices_and_context_window.json` | `mode`, token limits, prices, `supports_*` flags, `deprecation_date` [LITE]. | MIT (not `litellm/enterprise/`) | LiteLLM |
| `@continuedev/llm-info` | A table of templates, capabilities and aliases, kept by hand. The repo copy says version 1.0.10. The npm registry lists 1.8.0. The last commit on the `main` branch is from 2026-07-21 [CONT][NPM]. | Apache-2.0 | Continue |
| `@cline/llms` v0.2.3 | Cline's catalog, built from models.dev [CLINE][NPM]. | Apache-2.0 | Cline |
| Vendor SDK list calls: `@anthropic-ai/sdk` and `openai` | `client.models.list()` with paging that the SDK handles [ANT-TS][OAI-TS][NPM]. | Apache-2.0 | Official SDKs |
| `@agentclientprotocol/sdk` | The official ACP library for TypeScript. The `claude-agent-acp` adapter imports it [ACP-KM][NPM]. | Apache-2.0 | `claude-agent-acp` |

The two models.dev files do not agree with the README. The README says that in v1 "Specialized model types are omitted by default" and that "The currently supported model type is `decision`" [MDEV]. The v1 file that I downloaded without a filter still held 421 typed models. I could not reconcile the two statements. The v1 `type` is also patchy. Of the 59 v1 model IDs that contain "embed" (in any letter case), 57 have the type `embedding`. Two have no type: `tinfoil/nomic-embed-text` and `sap-ai-core/amazon--titan-embed-text`. In v2, the same two models have the type `chat`. By name, both look like embedding models. A shared data set can therefore label an unlisted embedding model as chat.

### 7. Three lessons for Nimbalyst

These lessons are my reading of the sources above. The sources do not state them.

**Lesson 1. Ask the agent for its list. Call the vendor only for providers that have no agent.**
The Claude Agent SDK, Codex and ACP agents already know which models they accept. `supportedModels()`, `model/list` and the ACP `model` config option give that list. The SDK's `setModel()` rejects other names and keeps the old model [CC-ERR]. The errors page tells clients to use `supportedModels()` to list the models they can switch to [CC-ERR]. The `claude-agent-acp` adapter keeps no list of its own and narrows the SDK list to what a gateway serves [ACP-KM][ACP-GWM]. So each provider should return a small common record (ID, label, hidden flag, default flag, source) from the call it already makes. An ACP agent shows its model option in the `session/new` reply. A picker before the chat needs `session/options` (only when the agent advertises it) or a stored list from an earlier session. Do not call `session/options` on a timer, because an agent can start a process for each call [ACP-CFG].

**Lesson 2. The list rarely says "chat". Use the provider's own flag first, then a shared data set. Decide the "unknown" rule on purpose.**
OpenAI's list has no type field. Anthropic's has none either [ANT-LIST][OAI-SPEC]. Google, OpenRouter, Ollama, Copilot and Codex do send a usable flag (`supportedGenerationMethods`, `output_modalities` and `endpoints`, `capabilities`, `capabilities.type`, `hidden`) [GEM-MODELS][OR-MODELS][OLL-API][ZED][CDX-MODEL]. For ID-only lists, OpenCode and Cline look the ID up in models.dev, which labels each model's `type`. Both keep a model that has no match [OC-SPEC][CLINE]. Shared data sets have gaps (see the two "embed" models in section 6). The user wants a new model to show at once, so an unmapped embedding or audio model can show with a "New" tag. Plan a one-click way to hide a model, as OpenCode does with `disabled: true` [OC-SPEC]. Also decide whether "show at once" overrides a provider's own hide flag, such as Codex `hidden` or Copilot `model_picker_enabled: false`. Three tools hide or limit models on purpose. Codex hides them by default [CDX-DOC]. Claude Code turns gateway discovery off by default [CC-GW]. Zed offers only the default model when Copilot Free rejects the rest [ZED]. I do not know the user's intent on this point (unverified).

**Lesson 3. Make "New" a local fact. Layer the list: bundled, then cached, then live.**
The APIs give no safe date for "new". Anthropic's `created_at` can be an epoch value, and the SDK and Codex lists have no date [ANT-LIST][SDK-TS][CDX-MODEL]. So Nimbalyst should store the first time it saw each model ID, per provider and account. It should take a silent baseline on the first run, or every model shows "New". This is my recommendation. No tool that I read does it. Most tools that I read serve a list before the network answers. Codex has a bundled catalog and a 300 second cache [CDX-MGR]. OpenCode has a bundled snapshot and a 5 minute refresh [OC-MDEV]. Claude Code has a cache file [CC-GW]. LiteLLM has a bundled backup [LITE]. Zed shows no Anthropic models until the first fetch ends, which is the case to avoid [ZED]. Check a refreshed list before it replaces the last good one. LiteLLM tests the model count and shrink ratio [LITE]. OpenCode ignores an empty catalog [OC-MDEV]. Cline's generator needs all sources to succeed [CLINE]. Key each cache by endpoint and account, as OpenCode and Codex do [OC-SPEC][CDX-MGR]. Keep models that the user added by hand, as OpenCode and Zed do [OC-SPEC][ZED]. Ignore unknown fields and enum values, and treat a missing field as unknown, never as `false`. Codex has `ReasoningEffort::Custom`, and the OpenCode spec says: "Decoders ignore fields they don't know and treat a missing field as unknown, never as `false`." [CDX-CORE][OC-SPEC]

#### Unverified items (no primary source found)

- Whether OpenAI's list returns embedding, audio, image and moderation models. Other tools assume it does.
- Whether every Anthropic list entry is a chat model, and what a null `capabilities`, `max_input_tokens` or `max_tokens` means.
- The error class or code that `setModel()` throws, and its behavior outside streaming input mode.
- Whether GitHub Copilot CLI ever sent the removed ACP `models` field, and whether it advertises `session/options`.
- The format of the GitHub Copilot chat `/models` API. I know it only from Zed's code.
- Whether calls still work for a model that LiteLLM has not mapped.
- Whether Continue caches its model lists in code that I did not read.
- Whether a picker file that I did not download shows a "New" tag.
- Why the models.dev v1 file holds typed models although the README says that v1 omits specialized types.

#### Quick tests that would settle three of them (they need keys, so the lead decides)

- Copilot: start `copilot --acp --stdio` with a test ACP client. Log the `initialize` reply (look for `sessionCapabilities.options`) and the `session/new` reply (look for `configOptions` with category `model`, and for a legacy `models` field).
- OpenAI: call `GET /v1/models` with a test key. Count the IDs that look like embedding, audio, image or moderation models.
- Claude Agent SDK: call `setModel("claude-opus-9")` on a streaming query. Log the type and the message of what it throws.

### Sources

Commit pins are the heads of the default branches at the time I read each file on 2026-12-20. A head can move after that.

**Anthropic**

- [ANT-LIST] "List Models" - Claude API docs — https://platform.claude.com/docs/en/api/models/list . The Onyx copy has the title "List Models - Claude API Reference" — https://platform.claude.com/docs/en/api/http/models/list
- [ANT-BETA] "List Models" (beta) - Claude API docs — https://platform.claude.com/docs/en/api/beta/models/list
- [ANT-GET] "Get a Model" - Claude API docs — https://platform.claude.com/docs/en/api/models/retrieve
- [ANT-VER] "API versions" - Claude API docs — https://platform.claude.com/docs/en/api/versioning
- [ANT-TS] "List Models", TypeScript SDK page - Claude API docs — https://platform.claude.com/docs/en/api/typescript/models/list

**OpenAI**

- [OAI-LIST] "List models" - OpenAI API reference — https://developers.openai.com/api/reference/resources/models/methods/list
- [OAI-SPEC] OpenAI OpenAPI spec, title "OpenAI API", version 2.3.0, file `openapi.yaml` at commit a87fd4c771 (2026-12-18, MIT) — https://github.com/openai/openai-openapi/blob/a87fd4c771/openapi.yaml
- [OAI-GUIDE] "Model selection" - OpenAI API docs — https://developers.openai.com/api/docs/guides/model-selection
- [OAI-MODELS] "Models" - OpenAI API docs — https://developers.openai.com/api/docs/models
- [OAI-ALL] "All models" - OpenAI API docs — https://developers.openai.com/api/docs/models/all
- [OAI-PAGE] "GPT-6.3 Astra" - OpenAI API docs — https://developers.openai.com/api/docs/models/gpt-6.3-astra
- [OAI-TS] "List models", TypeScript - OpenAI API reference — https://developers.openai.com/api/reference/typescript/resources/models/methods/list

**Other list APIs**

- [GEM-MODELS] "Models" - Gemini API reference — https://ai.google.dev/api/models (redirects to https://aistudio.google.com/api-reference/models)
- [GEM-LIST] "Listing models" - Gemini API reference — https://ai.google.dev/api/models/list-models
- [OR-MODELS] "List all models and their properties" - OpenRouter API reference — https://openrouter.ai/docs/api-reference/models/get-models
- [OLL-API] Ollama API docs, file `docs/api.md` (MIT) — https://github.com/ollama/ollama/blob/main/docs/api.md

**Claude Agent SDK and Claude Code**

- [SDK-TS] "Agent SDK reference - TypeScript" - Claude Code Docs — https://code.claude.com/docs/en/agent-sdk/typescript
- [CC-ERR] "Error reference" - Claude Code Docs — https://code.claude.com/docs/en/errors
- [CC-GW] "Claude Code gateway compatibility guide" (section "Model discovery") - Claude Code Docs — https://code.claude.com/docs/en/llm-gateway-protocol
- [ACP-KM] `agentclientprotocol/claude-agent-acp`, file `src/known-models.ts` at commit 37be4f3713 (2026-12-16, Apache-2.0) — https://github.com/agentclientprotocol/claude-agent-acp/blob/37be4f3713/src/known-models.ts
- [ACP-GWM] `agentclientprotocol/claude-agent-acp`, file `src/gateway-models.ts` at commit 37be4f3713 — https://github.com/agentclientprotocol/claude-agent-acp/blob/37be4f3713/src/gateway-models.ts

**Codex**

- [CDX-DOC] "Codex App Server" (section "List models (`model/list`)") - OpenAI developer docs — https://developers.openai.com/codex/app-server
- [CDX-MODEL] `openai/codex`, file `codex-rs/app-server-protocol/src/protocol/v2/model.rs` at commit ad29dc197a (2026-12-20, Apache-2.0) — https://github.com/openai/codex/blob/ad29dc197a/codex-rs/app-server-protocol/src/protocol/v2/model.rs
- [CDX-CORE] `openai/codex`, file `codex-rs/protocol/src/openai_models.rs` at commit ad29dc197a — https://github.com/openai/codex/blob/ad29dc197a/codex-rs/protocol/src/openai_models.rs
- [CDX-MGR] `openai/codex`, folder `codex-rs/models-manager` (files `src/manager.rs`, `src/cache.rs`, `src/catalog.rs`, `models.json`) at commit ad29dc197a — https://github.com/openai/codex/tree/ad29dc197a/codex-rs/models-manager
- [CDX-COMMON] `openai/codex`, file `codex-rs/app-server-protocol/src/protocol/common.rs` at commit ad29dc197a (registers `model/list`) — https://github.com/openai/codex/blob/ad29dc197a/codex-rs/app-server-protocol/src/protocol/common.rs

**ACP and Copilot CLI**

- [ACP-CFG] "Session Config Options" - Agent Client Protocol — https://agentclientprotocol.com/protocol/session-config-options
- [ACP-UPD] "RFD Updates" - Agent Client Protocol (entries of June 1, 2026 and December 15, 2026) — https://agentclientprotocol.com/rfds/updates
- [ACP-SCH] `agentclientprotocol/agent-client-protocol` (Apache-2.0), files `schema/v1/schema.json`, `schema/v1/schema.unstable.json`, `schema/v1/meta.json`, `schema/v1/CHANGELOG.md`, `schema/v2/schema.json`, `schema/v2/schema.unstable.json` at commit 0514d64fa2 (2026-12-16) — https://github.com/agentclientprotocol/agent-client-protocol/tree/0514d64fa2/schema
- [CPL-LOG] `github/copilot-cli`, file `changelog.md` at commit 49a60cb4d6 (2026-12-18, versions up to 1.0.129; GitHub reports the licence as NOASSERTION) — https://github.com/github/copilot-cli/blob/49a60cb4d6/changelog.md
- [CPL-ACP] "Copilot CLI ACP server" - GitHub Docs — https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server
- [CPL-GHB] "ACP support in Copilot CLI is now in public preview" - GitHub changelog, 2026-01-28 — https://github.blog/changelog/2026-01-28-acp-support-in-copilot-cli-is-now-in-public-preview/

**Prior art**

- [OC-SPEC] OpenCode spec "Gateway model discovery", file `specs/v2/gateway-model-discovery.md` at commit baeb188146 (2026-12-20, MIT) — https://github.com/anomalyco/opencode/blob/baeb188146/specs/v2/gateway-model-discovery.md
- [OC-MDEV] OpenCode, file `packages/core/src/models-dev.ts` at commit baeb188146 — https://github.com/anomalyco/opencode/blob/baeb188146/packages/core/src/models-dev.ts
- [OC-SNAP] OpenCode, files `packages/core/script/update-models-snapshot.ts` and `packages/core/src/models-dev/bundled.ts` at commit baeb188146 — https://github.com/anomalyco/opencode/tree/baeb188146/packages/core
- [OC-DOCS] OpenCode docs, files `services/site/src/docs/content/providers.mdx` and `services/site/src/docs/v1/content/cli.mdx` at commit baeb188146 — https://github.com/anomalyco/opencode/tree/baeb188146/services/site/src/docs
- [OC-TUI] OpenCode, files `packages/tui/src/component/dialog-model.tsx` and `packages/tui/src/component/model-options.tsx` at commit baeb188146 — https://github.com/anomalyco/opencode/tree/baeb188146/packages/tui/src/component
- [MDEV] models.dev, `README.md` at commit 8ee62b0a6a (2026-12-20, MIT) and the live files — https://github.com/anomalyco/models.dev ; https://models.dev/api.json ; https://models.dev/experimental/v2.0/api.json
- [ZED] Zed (`zed-industries/zed`, commit 424843ec7f, 2026-12-20), files `crates/language_models/src/provider/` (`anthropic.rs`, `open_ai.rs`, `google.rs`, `open_router.rs`, `ollama.rs`, `copilot_chat.rs`, `model_catalog_cache.rs`, `mistral.rs`, `x_ai.rs`, `opencode.rs`), `crates/anthropic/src/anthropic.rs`, `crates/google_ai/src/google_ai.rs`, `crates/open_router/src/open_router.rs`, `crates/ollama/src/ollama.rs`, `crates/copilot_chat/src/copilot_chat.rs`, `crates/language_model/src/registry.rs`, `crates/agent_ui/src/model_selector.rs` — https://github.com/zed-industries/zed/tree/424843ec7f/crates
- [CLINE] Cline (`cline/cline`, commit 9989d14323, 2026-12-16, Apache-2.0), files `apps/vscode/src/core/controller/models/refreshOpenRouterModels.ts`, `providerCatalogShared.ts`, `refreshClineRecommendedModels.ts`, `apps/vscode/src/sdk/model-catalog/catalog.ts`, `chat-models.ts`, `apps/vscode/webview-ui/src/components/settings/ClineModelPicker.tsx`, `sdk/packages/llms/src/catalog/README.md`, `catalog-live.ts`, `sdk/packages/llms/src/providers/config.ts`, `sdk/packages/shared/src/llms/model-info.ts` — https://github.com/cline/cline/tree/9989d14323
- [CONT] Continue (`continuedev/continue`, commit 5522c6f44c, 2026-07-21, Apache-2.0), files `core/llm/fetchModels.ts`, `core/config/load.ts`, `core/llm/llms/OpenAI.ts`, `packages/llm-info/` — https://github.com/continuedev/continue/tree/5522c6f44c
- [LITE] LiteLLM (`BerriAI/litellm`, commit 71d7c264dd, 2026-12-20), files `model_prices_and_context_window.json`, `litellm/litellm_core_utils/get_model_cost_map.py`, `litellm/__init__.py`, `litellm/utils.py`, `litellm/model_prices_and_context_window_backup.json`, `LICENSE` — https://github.com/BerriAI/litellm/tree/71d7c264dd
- [NPM] npm registry records read on 2026-12-20: `@anthropic-ai/sdk` 1.23.0 (Apache-2.0), `openai` 7.80.0 (Apache-2.0), `@agentclientprotocol/sdk` 2.15.0 (Apache-2.0), `@continuedev/llm-info` 1.8.0 (Apache-2.0), `@cline/llms` 0.2.3 (Apache-2.0), `@github/copilot` 1.0.129 ("SEE LICENSE IN LICENSE.md") — https://www.npmjs.com/
