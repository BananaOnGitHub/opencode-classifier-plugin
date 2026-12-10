# .agent/STATE.md

Last updated: 2026-12-10
Current phase: Phase 5 complete. Awaiting user review before any live validation or global config changes.

## Phase 5 — Delivered

- **Mandatory single-request spending authorization (`src/routing/authorization.ts`, `src/v2-auto.ts`)**: Subscription models (verified OAuth/ACP + Phase 2 quota) and verified free models (`classifyFreeModel`) may route automatically. Any potentially billable provider/model (`isPotentiallyBillable`) requires explicit per-request confirmation via OpenCode 2.5.1's `ctx.session.form.create` + `form.replied` / `form.cancelled` events before dispatch, presenting proposed provider/model, estimated cost, remaining budget, and fallback reason with `default: false`. Approval defaults to denied when absent, cancelled, declined, timed out, or if `ctx.session.form` is unavailable, is never persisted across turns, and stops automatic routing so manual model selection is required.
- **User-facing diagnostics & dry-run (`src/v2-diagnostics.ts`, `src/v2-auto.ts`, `src/v2.ts`, `src/v2-failover.ts`)**: Added `/auto-status`, `/router-explain`, and `/router-dry-run` commands (alongside `/auto-off`). Because OpenCode Desktop 2.5.1 renders `ctx.session.synthetic` only as a collapsed single-line summary under `Updates` (hiding `text`), diagnostics now wait on `ctx.session.wait` and post wrapped `[Model Router report]` Markdown messages via `ctx.session.prompt(..., { delivery: "steer", resume: false })` (matching `@slkiser/opencode-quota`), with `prompt`, `context`, `compaction`, `generate`, and `title` hooks stripping diagnostic reports so they never trigger inference, routing, or session titling; falls back to `synthetic` only if `session.prompt` is absent. Documented the known Desktop 2.5.1 `resume: false` inbox sidebar spinner behavior in `README.md`.
- **Abnormal termination reservation recovery & privacy review (`src/routing/spending.ts`, `src/v2-auto.ts`)**: Added `spending.releaseSession(sessionID)` called on prompt admission, `/auto-off`, and `session.deleted`, complementing TTL pruning for crashed turns. Audited V2 Auto modules: zero `connection.resolve` calls, zero `apiKey` reads, zero raw prompt persistence in `ctx.storage` or trace logs, and all external classification (`decision.enabled`), paid fallback, spending, and unrelated automations (`autoMode`, `context.*`, `routing.agents`) remain disabled by default.
- **Installation, configuration, & live validation docs (`README.md`, `opencode.example.jsonc`)**: Documented WSL2 backend + standalone Windows Desktop installation (confirming Desktop's remote GUI-plugin limitation is not a prerequisite since the router runs server-side via native V2 primitives), OpenCode Quota `system.exportFile: true` setup, ready-to-use `discover: true` + `fallback.free.enabled: true` + `fallback.openrouter.enabled: false` configuration, and a minimal low-impact live validation sequence.

### Phase 5 validation & upstream diff review

- `npm run check`: TypeScript passes; **228 tests passed, 0 failed** (including `test/phase5.test.ts` covering mandatory authorization, non-OpenRouter billable denial, single-request approval non-persistence, `/auto-status`, `/router-explain`, `/router-dry-run`, no prompt leakage, and default-disabled flags).
- `npm_config_cache=/tmp/npm-cache npm run pack:check`: passes (`opencode-classifier-plugin-1.1.0.tgz`, 50 files, excluding `test/`).
- `git diff --check`: passes.
- Upstream diff (`git diff --stat origin/HEAD`): 29 files changed vs upstream (`67160cd`), isolating V1 legacy behavior while replacing V2 with native OpenCode 2.5.1 Auto routing, Quota v3 integration, local classification, quota pacing, stickiness/ACP friction, tiered fallback, spending controls, and per-request metered authorization.
- No live inference requests, API charges, global OpenCode configuration edits, package publications, pushes, or PRs were performed.

## Phase 4 — Delivered

- **Tiered fallback & free-model discovery (`src/routing/fallback.ts`, `src/v2-auto.ts`)**: Strict priority order: eligible subscription models first, then genuinely free models (`routing.models.fallback.free.enabled`, default `false`), then strictly opt-in OpenRouter paid fallback (`routing.models.fallback.openrouter.enabled`, default `false`). `classifyFreeModel` never treats empty `cost: []` or unverified zero prices on arbitrary providers as free; it accepts active `experimental.promotion.factor === 0`, OpenRouter `:free` tiers, native `opencode`/`opencode-zen` models with explicit `0/0` cost or `-free` suffix, or explicit `fallback.free.models`. Supports `openrouter/auto` when `allowAutoRouter: true` while still blocking recursive `jev-model-router/auto`. All fallback selections still pass capability, context, vision, variant, and quality-floor checks.
- **Failure classification, scoped cooldowns, & safe retry failover (`src/routing/health.ts`, `src/v2-failover.ts`, `src/v2-auto.ts`)**: Verified against `@opencode/plugin` 2.5.1 and `@opencode/schema` (`SessionError.Error` with `retryAfterMs`, `response.body`, `status`; `SessionMessageAssistantTool` with `executed` / `state.status`; provider-scoped `antigravity-acp` retry hooks). `classifyProviderError` distinguishes `aborted`, `quota_exhausted` (`pool` cooldown), `rate_limit` (`model` for 429 vs `provider` for 529/overloaded), `auth` (`provider` cooldown), `network` (`provider` cooldown), and `invalid_request` (`model` cooldown, non-retryable on generic 400). Respects provider `retryAfterMs` and parsed `resets at` / `retry after` strings. `createFailoverHook` bounds retries via `maxRetries`, tracks per-turn visited models, refuses blind replay (`hasCurrentTurnSideEffects`) when the current turn already ran tools or produced >= 200 chars of partial output, preserves manual selections, and updates persisted Auto ownership across switches.
- **Conservative spending controls (`src/routing/spending.ts`, `src/v2-auto.ts`)**: Disabled by default (`routing.models.spending.enabled: false`). Paid OpenRouter fallback fails closed unless `spending.enabled: true` and `maxSpendUsd > 0`. Distinguishes `maxSpendUsd` (local cumulative cap), `localSpentUsd`, `activeReservedUsd` (serialized concurrent session reservations in `ctx.storage` under `routing.spending.v1`), `parseOpenRouterAllowance` (`providers.openrouter` in `quota-export.json` v3), and `estimateFallbackRequestCostUsd` (using `conservativeUnpricedUsd` when pricing is incomplete, such as `openrouter/auto`). Fails closed on stale, errored, unavailable, or missing external allowance (`requireExportAllowance: true`), settles actual `session.step.ended` cost, and releases reservations on idle/failure/deletion. Documentation clearly separates local estimated limits from provider-enforced hard caps.

### Phase 4 validation

- `npm run check`: TypeScript passes; **224 tests passed, 0 failed** (including `test/phase4.test.ts` and `test/failover.test.ts`).
- `npm_config_cache=/tmp/npm-cache npm run pack:check`: passes (includes `src/routing/fallback.ts` and `src/routing/spending.ts`).
- `git diff --check`: passes.
- Focused automated tests cover subscription exhaustion, tiered fallback priority, free-model verification, OpenRouter & `openrouter/auto` opt-in, scoped model/provider/pool cooldowns, `retryAfterMs` & ISO reset parsing, bounded retries, visited-model exclusion, side-effect replay guard, manual model preservation, stale OpenRouter budget rejection, and concurrent session budget reservations.
- No live inference requests, API charges, or global OpenCode configuration changes were made.

## Phase 3 — Delivered

- **Local deterministic task classification (`src/routing/local-classifier.ts`, `src/classifier.ts`)**: Default `routing.models.classifier: "local"` evaluates task complexity (`fast`/`normal`/`deep`), `coding`, `research`, `deepReasoning`, `highRisk`, `needsTools`, `needsVision` (without false positives on words like `"docker image"`), and `estimatedInputTokens`/`estimatedOutputTokens`/`estimatedTurns` from prompt text, attachments, and optional `ctx.session.context` / `session.tokens` without making any inference or external HTTP requests. External Jev classification stays strictly opt-in (`classifier: "external"` AND `decision.enabled: true`) with local fallback.
- **Live catalog discovery & configurable profiles (`src/v2-auto.ts`, `src/routing/profile-source.ts`, `src/routing/derive.ts`)**: Supports `routing.models.discover: true` and wildcard candidates (`"*"`, `"provider/*"`) in addition to explicit `provider/model[#variant]` refs; discovers live `id`, `limit.context`, `capabilities`, `variants`, `cost`, and `time.released` (with `time.released = 0` on ACP treated as unknown rather than stale). `routing.models.profiles` merges user-configured overrides by exact ref, model ID, canonical ID, or glob pattern onto curated or `models.dev`-derived profiles, while `derive.ts` normalizes dot/hyphen spellings, effort suffixes, and token-bounded speed hints (`FAST_NAME`/`SLOW_NAME` no longer match `"gemini"` as `"mini"`), and `SpeedTracker` (`src/v2-speed.ts`) overlays measured `session.step.started`/`ended` throughput.
- **Quota hard gates, multi-window pace, & expiring capacity (`src/quota/opencode-export.ts`, `src/routing/pace.ts`, `src/routing/select.ts`)**: `createExportQuotaLedger` bridges `quotaForModel` to `QuotaLedger` using family-scoped pools (`google-agy:gemini`, `google-agy:claude_gpt`, `openai`, `copilot`). Phase 2's fail-closed rules (`exhausted`, `reserved`, `stale`, `unknown`, `unavailable`) act as hard constraints before scoring. `paceHeadroomOf` and `expiringShareOf` evaluate all simultaneous windows (`min` across windows so a tight longer/shorter window blocks expiring-capacity bonuses), preferring capacity that would otherwise expire unused while honoring provider-specific reserves.
- **Session stickiness, cache-loss & ACP friction (`src/routing/select.ts`, `src/v2-auto.ts`)**: Tracks Auto's incumbent model across turns (`lastRouted.model`) and applies `routing.models.stickiness` (`switchThreshold` + context-scaled `cacheFriction` + `acpSwitchPenalty` for crossing into/out of `antigravity-acp`). Same-model effort escalation updates only the `#variant` without paying cross-provider switch friction.
- **Structured locally inspectable explanations (`src/routing/select.ts`, `src/v2-auto.ts`)**: `buildRoutingExplanation` emits candidate scores, `scoreBreakdown`, exclusions, selected effort/variant, classification signals, quota status/pressure, and stickiness/switch friction; persisted per-session under `routing.auto.v1/${sessionID}` (`lastDecision`) and traced locally (`v2 Auto decision`). Manual model selection, `/auto-off`, restart persistence, and `session.deleted` cleanup remain unchanged.

### Phase 3 validation

- `npm run check`: TypeScript passes; **217 tests passed, 0 failed**.
- `npm run pack:check`: passes, including `src/routing/local-classifier.ts`.
- `git diff --check`: passes.
- Focused synthetic tests in `test/phase3.test.ts` and `test/v2.test.ts` cover local classification (simple edits, Q&A, standard coding, deep debugging, research, vision, high-risk, long context), wildcard & live catalog/variant discovery, configurable profile overrides, ACP `time.released = 0`, multi-window pace & expiring capacity preference, session stickiness + cache-loss + ACP friction, variant escalation without provider switching, external classifier opt-out, and structured explanations.
- No live inference, paid fallback/retry orchestration, spending controls, or global OpenCode configuration edits were made.

## Phase 2 — Delivered

- V2 Auto reads the existing `quota-export.json` directly using filesystem read + JSON parse. It does not invoke `opencode-quota show`, start native provider runtimes, refresh data, call provider endpoints, or resolve provider credentials. The existing V1 `ai-usagebar` adapter is unchanged.
- Verified against the checked-out `opencode-quota` **6.3.0**, `src/lib/quota-export-types.ts`, `src/lib/quota-export.ts`, `src/settings/display.ts`, `src/settings/file.ts`, and `src/lib/opencode-runtime-paths.ts`. Export schema is version 3: top-level `exportedAt`, `fromCache`, `cacheAgeSeconds`, and `providers`; provider rows use statuses `ok`, `partial`, `error`, or `unavailable`; entries distinguish `renderType: "percent"` (`percentRemaining`) from `renderType: "value"` (`value`), and carry `resultType`, `window`, `windowDurationMinutes`, `resetAt` (Unix seconds), account and authority metadata. The server publisher writes the export from an already-held snapshot and makes no provider request for publication.
- Export path precedence: explicit `routing.models.quota.exportPath`, then read-only parsing of `system.exportPath` from Quota's JSONC `settings.jsonc` under `OPENCODE_CONFIG_DIR` or the XDG config directory, then `$XDG_CACHE_HOME/opencode/quota-export.json` (default `~/.cache/opencode/quota-export.json`). The new direct `jsonc-parser` dependency is used only to read this optional path setting; no settings are written or credentials read.
- Runtime-to-export defaults: OpenAI → `openai`, Antigravity ACP → `google-agy`, Copilot → `copilot`; runtime aliases include `chatgpt`, `codex`, `google-agy-auth`, and Copilot runtime spellings. `quota.providers` can explicitly map runtime IDs to export provider IDs (and overrides the V2 fallback `routing.models.providerPools`), while `routing.models.providerAliases` can map a runtime alias. No `openrouter` or other paid fallback is introduced.
- Applicable quota rows are only `resultType: "quota"`; MCP and Code Review rows do not gate general model inference. All applicable simultaneous windows must clear the reserve. `windowDurationMinutes` and recognized labels map to seconds; source `resetAt` is retained as ISO time. If an applicable reset has passed, the data is stale. OpenAI `Codex` has a 25% default reserve because it may not match the ChatGPT entitlement in OpenCode; all other providers default to `routing.models.safetyMargin` (10%). `quota.reserves` overrides are fractions (0–0.9), keyed by runtime or export provider.
- Status behavior is fail-closed: absent/malformed exports or missing providers are unavailable; old provider `fetchedAt` or passed reset is stale; a known zero/negative remaining percentage is exhausted; remaining quota at/below reserve is reserved; provider errors/partial rows/unmatched windows/missing percentages are unknown. Only an explicit `resultType: "quota"` value row with `Unlimited` is unrestricted. A balance row such as unlimited Codex credits, an absent row, or `quota.enabled: false` is never treated as unlimited. For multiple account rows, the most constrained applicable windows are combined, conservatively.
- Auto retains Phase 1's incumbent preference, persisted route ownership, manual override behavior and native `switchModel`. It tries the quota gate before checking the provider's public OAuth connection kind; ACP still needs no OpenCode credential metadata. If all candidates are not known safe, prompt admission fails and the user may select a model manually.
- Documentation and `opencode.example.jsonc` now require enabling Quota's **Quota file (JSON)** (`system.exportFile: true`) and describe path discovery, staleness, family mapping, and reserves.

### Phase 1 test-reduction review

- Compared the committed Phase 0 V2 test file with the Phase 1 version: the V2 adapter suite went from 26 to 15 tests, while the overall suite went from 199 to 188. This was an intentional adapter replacement: the removed cases were coupled to the former V2 Jev + `ai-usagebar` subscription router, its quality-floor/scoring, retry wiring, or its V2 speed observer—not missing Phase 1 source behavior. The deterministic replacement covered the core Auto selection, persistence, manual selection and ACP cases.
- Reintroduced V2 integration coverage for optional permission handling (host allow/deny, cached safe decision, risky ask, classifier failure), optional agent routing, and optional capability-context narrowing. Current `test/v2.test.ts` has 24 tests; the only two former V2 tests without a live V2 equivalent are the speed-persistence hook and router retry failover. Speed is not consumed by deterministic Phase 2 and can be revisited with Phase 3 scoring; retry/failover remains explicitly deferred to Phase 4. The independent pure speed observer, permission, capability, and failover suites still run.

### Phase 2 validation

- `npm run check`: TypeScript passes; **209 tests passed, 0 failed**.
- `npm run pack:check`: passes; the tarball includes `src/quota/opencode-export.ts` and `test/opencode-export.test.ts` is excluded as expected.
- `git diff --check`: passes.
- Focused fixture coverage includes v3 validation, XDG/default and custom JSONC export paths, runtime/provider aliases, Copilot/OpenAI/AGY quota rows, family-scoped shared AGY windows, multiple windows/accounts, durations and resets, per-provider age vs global `cacheAgeSeconds`, reserves, exhausted/partial/error/unavailable/stale/unknown/unrestricted distinctions, and V2 manual/Auto behavior when quota is bad.
- No live inference, quota refresh, provider endpoint request, global OpenCode configuration change, or edit to the Quota/ACP checkouts was made.

## Phase 1 — Delivered

- `src/v2-auto.ts` registers **Model Router → Auto** using the existing `jev-model-router/auto` ref. The enabled virtual provider has no endpoint or driver. OpenCode 2.5.1's AISDK resolver rejects a missing SDK before dispatch if the marker is invoked directly.
- `routing.models.candidates` is an ordered list of explicit `provider/model[#variant]` refs. Each routed admission checks the live catalog using the picker-facing `id`, not the wire `modelID`. Keep the current eligible ref (including variant), otherwise pick the first eligible ref. Missing, disabled, deprecated, non-chat and excluded entries and unavailable configured variants are skipped. No eligible candidate fails the admission.
- Native provider gates: active OAuth connection metadata for `openai` and `github-copilot`; `antigravity-acp` models must come from the `aisdk:antigravity-acp` bridge, with no credential lookup. The selected ACP runtime owns its authentication. Include ACP in Auto only when using the subscription login. Active OAuth does not prove allowance or rule out subscription overage. Auto does not inspect secrets or fetch quota.
- `ctx.session.switchModel` applies the target on the existing session before admission. `ctx.storage` holds the last successful Auto route and the host selection timestamp per session. Prompt admission checks the host model against persisted ownership on every turn and rechecks it before applying a switch. Native selection events and session deletion clear state; `/auto-off` clears state without changing the model or submitting a prompt. Sessions with no explicit model and child sessions do not enter Auto.
- The picker shows the routed model, not the Auto marker. Host `switchModel` emits no event for an exact same-model/variant selection, so use `/auto-off` in that case. A changed model/variant is recognized across restart, while an away-and-back sequence completed entirely without the plugin observing it is indistinguishable from an unchanged selection. A crash between the native switch and plugin storage write can leave the new model in manual mode; reselect Auto to re-arm it. The native switch has no compare-and-set parameter and applies to the session; busy/queued turn behavior still needs a real-host check.
- Phase 1 registers no router retry, permission, context, or agent hook by default. Optional upstream V2 features require `decision.enabled: true` **and** their own feature switches. Auto never uses the Jev or `ai-usagebar` path even with legacy options present. The V1 adapter retains its original behavior. `README.md` and `opencode.example.jsonc` describe the V2 configuration.
- API verification at `anomalyco/opencode` tag `v2.5.1` (`d98c6c183c72d0f9aa66108721b2a27c04936df2`): `packages/core/src/session/session.ts` (native switch/no-op), `packages/core/src/session/projector.ts` (projection and `time.updated`), `packages/core/src/session/prompt.ts` (pre-admission hook), `packages/core/src/session/runner/model.ts` (same-provider resolve guard), `packages/core/src/aisdk.ts` (no SDK, no dispatch), and `packages/schema/src/connection.ts` (public connection metadata). The package and lockfile now target `@opencode/plugin` 2.5.1.

### Phase 1 validation

- Shell available in this session. Baseline `npm run check`: 199 tests passed before edits. Current `npm run check`: typecheck plus 188 tests passed. The V2 adapter suite now exercises the isolated deterministic path instead of the upstream Jev/quota path; V1 and pure classifier/quota/scoring/retry suites still run.
- V2 mocked host checks cover registration, multiple turns, persisted state across plugin teardown/reload, cross-provider switching in one session, unchanged prompt contents, manual variant override, away-and-back selection, `/auto-off`, concurrent admissions, ACP without OAuth, unsupported candidates, no-route and failed-switch behavior, and deleted sessions. Typechecking uses the installed 2.5.1 plugin package. The dual entrypoint imports successfully; `npm run pack:check` and `git diff --check` pass.
- No live inference, provider quota reads, global OpenCode config changes, or changes to the installed Quota or ACP plugins. The mock history assertion covers the router's use of one session and unchanged admissions. Native rendering, ACP context handoff, busy/queued prompts, and restart behavior in the actual Desktop/WSL2 backend remain for an authorized integration run.

## Investigation Summary & Architectural Decisions

### 1. Adaptation vs. Fresh Implementation
- **Decision**: Adapt `opencode-classifier-plugin` (MIT) rather than building from scratch.
- **Rationale**:
  - Existing V2 adapter (`src/v2.ts`), `ctx.provider.transform` virtual Auto provider, `session.hook("prompt" | "context" | "retry")`, `ctx.storage` persistence pattern (`src/v2-speed.ts`), and pure `src/routing/` modules (`contracts.ts`, `catalog.ts`, `pace.ts`, `select.ts`, `exclude.ts`, `health.ts`, `speed.ts`) provide strong foundations and `node:test` coverage.
  - Reference patterns to incorporate:
    - `231self/model-router` (Apache-2.0): cache-aware session stickiness / switch-threshold hysteresis, persisted pin state, structured routing diagnostics.
    - `llucax/opencode-model-routing` (MIT): `opencode-quota` JSON consumption and calendar-month / window duration handling.

### 2. OpenCode v2 Runtime Findings (Verified in `@opencode/plugin` 2.2.5 & `anomalyco/opencode` `dev`)
- `ctx.session.switchModel({ sessionID, model })` is the required mechanism for cross-provider switching; `experimental.model.resolve` rejects cross-provider changes with `ModelUnavailableError`.
- `session.hook("prompt")` executes in `SessionPrompt.prepare` before message admission and before `SessionRunnerModel.resolve`.
- `PluginHooks.trigger` runs `retry` hooks sequentially in registration order; `entry.options.providerID` is matched against the failing `event.model.providerID`.
- `switchModel` updates `session.model` and emits `session.model.selected`, which updates the UI picker to the real routed model. Thus, Auto retention requires tracking `routedByUs` + `turnModel` (and persisting via `ctx.storage` so restarts do not lose Auto mode).

### 3. OpenCode Quota Integration Findings (Verified in `/home/bananas/Agent-Stuff/opencode-quota`)
- `opencode-quota` writes schema `version: 3` JSON to `$XDG_CACHE_HOME/opencode/quota-export.json` (default `~/.cache/opencode/quota-export.json`, configurable via `system.exportPath` in `opencode-quota/settings.jsonc`) whenever `system.exportFile` is enabled.
- **Key finding**: Native-runtime quota rows (`providers.openai` via Codex app-server, `providers["google-agy"]` via Antigravity CLI, both `acquisitionMethod: "local_cli"`) are held in memory by the server plugin and **are included in `quota-export.json`**, whereas `opencode-quota show --json` omits them. Reading `quota-export.json` avoids both subprocess overhead and redundant polling.
- **Provider ID mapping**:
  - `openai` -> runtime IDs `["openai", "chatgpt", "codex"]`
  - `google-agy` -> runtime IDs `["google-agy", "opencode-agy-auth", "google-agy-auth", "antigravity-acp"]` (token matching in current `subscriptions.ts` would fail to match `antigravity-acp` to `google-agy`).
  - `copilot` -> runtime IDs `["copilot", "github-copilot", "copilot-chat", "github-copilot-chat"]`
  - `openrouter` -> runtime ID `["openrouter"]` (budget/spend, not a quota-window subscription).
- **Model-scoped windows**: `google-agy` emits separate model-family windows (`gemini.five_hour`, `gemini.weekly`, `claude_gpt.five_hour`, `claude_gpt.weekly`). `scopePoolToModel` must scope `google-agy` models by family so exhaustion in one family does not block the other.
- **OpenAI ChatGPT vs Codex auth caveat**: Treat `providers.openai` Codex-reported quota defensively (configurable reserves, non-fatal fallback if absent/stale/unmapped).

### 4. Antigravity ACP Constraints (Verified in `AnotiaWang/opencode-antigravity-acp`)
- Registers provider `antigravity-acp` with `package: "aisdk:antigravity-acp"`, `time: { released: 0 }`, `cost: []`, and `variants` (`{ id }`).
- Already handles cross-model context handoff in `session.hook("context")` (`sanitizeForAcpModel` / `sanitizeForNonAcpModel`) and clears `input.system = []` for ACP requests.
- Does NOT store an OAuth credential under `ctx.integration.connection.active("antigravity-acp")`; `v2-discovery.ts` OAuth gate must allow `antigravity-acp` (and verify actual connection type for `openai` / `github-copilot`).
- Switching into/out of `antigravity-acp` tears down/rebuilds native context (`clearCompletedAcpTurn`), reinforcing the need for session stickiness in Phase 3.

### 5. Isolation of Unrelated Features & Privacy
- `src/config.ts` currently defaults `autoMode.enabled: true`, `context.enabled: true` (`toolOutput` + `capabilities`), and `decision.endpoint: "https://opencode.ai/zen/v1/systemone"`.
- Plan: Default `autoMode.enabled`, `context.enabled`, `context.toolOutput.enabled`, `context.capabilities.enabled`, and `routing.agents.enabled` to `false`; gate hook registration on those flags; make external Jev/System One classification strictly opt-in.

## Concrete Implementation Plan

### Phase 1 — Minimal Routing Integration (original plan; see results above)
- **Files**: `src/config.ts`, `src/types.ts`, `src/v2.ts`, `src/v2-route.ts`, `src/v2-discovery.ts`, `src/runtime.ts`, new `src/v2-session-store.ts` (or in `src/runtime.ts`), tests in `test/`.
- **Tasks**:
  1. Flip `autoMode.enabled` and `context.*` defaults to `false`; guard permission/context/agent hook registration accordingly.
  2. Rename/support clean Auto provider/model config (preserving backwards-compatible `jev-model-router/auto` or configurable virtual provider/model ID).
  3. Persist per-session Auto state (`routedByUs`, `turnModel`, `lastRoutedModel`) in `ctx.storage` so Auto survives restarts and manual overrides clear it reliably.
  4. Implement deterministic Phase 1 routing among explicitly configured/discovered `openai`, `antigravity-acp`, and `github-copilot` models (no Jev call, no intelligent scoring yet).
  5. Bypass OAuth credential check for `antigravity-acp` and handle ChatGPT/Copilot connection shapes cleanly.
  6. Add unit/integration tests mocking V2 `Plugin.Context`.

### Phase 2 — Quota Integration
- **Files**: `src/quota/opencode-quota.ts` (new), `src/quota/ledger.ts` (adapt/replace `usagebar.ts` dependency), `src/routing/subscriptions.ts`, `src/routing/contracts.ts`, `src/routing/pace.ts`, `src/v2-discovery.ts`, `test/quota.test.ts`.
- **Tasks**:
  1. Implement `QuotaExport` v3 reader for `quota-export.json` (respecting `XDG_CACHE_HOME` and optional `system.exportPath` in `opencode-quota/settings.jsonc`).
  2. Map `openai`, `google-agy`, and `copilot` export entries into `QuotaPoolState` / `QuotaWindow`, handling `percentRemaining` (< 0 clamped safely), `resetAt` (Unix seconds -> ISO), `windowDurationMinutes`, `status` (`ok`/`partial`/`error`/`unavailable`), and cache age / staleness (`cacheAgeSeconds`, `fetchedAt`).
  3. Extend `scopePoolToModel` for `google-agy` model families (`gemini` vs `claude_gpt`).
  4. Enforce configurable quota reserves (`safetyMargin`) and deterministic quota-aware selection with recorded/mocked quota fixtures.

### Phase 3 — Intelligent Selection
- **Files**: `src/classifier.ts`, `src/routing/curated-models.ts`, `src/routing/derive.ts`, `src/routing/select.ts`, `src/routing/stickiness.ts` (new), `src/v2.ts`, tests.
- **Tasks**:
  1. Implement local deterministic/heuristic task classifier (complexity, reasoning effort, context size, tool/vision needs, code/research signals) as the default; keep external classification strictly opt-in.
  2. Update model capability profiles / aliases for real OpenAI, Antigravity ACP, and Copilot model IDs (handling `time.released = 0` on ACP models).
  3. Add session stickiness / cache-aware switch threshold (hysteresis) so the router avoids needless cross-provider/cross-model thrashing unless capability, context, or quota pressure justifies switching.
  4. Score candidates using task fit, reasoning effort, context capacity, pace-adjusted quota pressure relative to reset time, and stickiness bonus.

### Phase 4 — Fallback & Spending Controls
- **Files**: `src/config.ts`, `src/v2-failover.ts`, `src/routing/health.ts`, `src/routing/fallback.ts` (new), `src/routing/select.ts`, tests.
- **Tasks**:
  1. Add optional free-model fallback (e.g., OpenCode native free models / `:free` models) and strictly opt-in metered OpenRouter fallback (disabled by default).
  2. Implement conservative budget/spending-cap enforcement using `opencode-quota`'s `openrouter` key row (fail closed if budget/spend cannot be verified).
  3. Improve cooldowns (per-model / per-quota-pool vs provider-wide) and bound failover retries per turn (`attempt` cap, visited-model exclusion) to prevent retry loops and recursive Auto routing.

### Phase 5 — Validation & Delivery
- **Files**: `README.md`, `opencode.example.jsonc`, diagnostics/commands (e.g. `/auto-status` or `/router-explain`), integration tests.
- **Tasks**:
  1. Add human-readable routing diagnostics explaining why a model was selected, retained (sticky), skipped, or rejected.
  2. Full regression & integration suite (`npm run check`, `npm run pack:check`).
  3. Live validation on user's OpenCode Desktop 2.5.1 + WSL2 backend (with user approval).

## Validation Results & Known Environment Constraints
- **Phase 0**: No code changes made; no tests executed.
- **Phase 0 environment note**: The Antigravity CLI sandbox could not spawn a shell. Phase 1 validated with the OpenCode shell.
- **Environment update (before Phase 3)**: Antigravity CLI was upgraded from the community Snap package (1.5.24) to Google's official standalone distribution (1.5.28); shell execution is now functional directly in this environment.
