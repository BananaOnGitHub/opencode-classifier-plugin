# AGENTS.md — OpenCode Intelligent Subscription-Aware Model Routing

This repository (`opencode-classifier-plugin`, MIT) is being adapted into an intelligent, privacy-conscious, subscription-aware model router for **OpenCode v2** (targeted at OpenCode Desktop 2.5.1 / WSL2 backend).

## Project Goals & Guardrails

- **Primary objective**: Maximize useful inference capacity across existing subscriptions (`openai` via ChatGPT auth, `antigravity-acp` via official `agy` runtime, `github-copilot`) while maintaining unified conversation history, minimizing unnecessary model/provider switching, and preventing unexpected API charges.
- **Native OpenCode v2 primitives only**: Register an `Auto` virtual model via `ctx.provider.transform`, route in `ctx.session.hook("prompt")`, switch cross-provider via `ctx.session.switchModel`, and keep manual model selection working. Retry routing belongs to Phase 4.
- **Quota source of truth (Phase 2)**: Consume normalized quota snapshots from `@slkiser/opencode-quota` (`~/.cache/opencode/quota-export.json`, schema v3) without duplicating provider polling or independently extracting credentials. The router reads the file only; it must never refresh providers or invoke their CLIs.
- **Security & compliance invariants**:
  - NEVER introduce unofficial Google auth, private Google endpoints, OAuth credential extraction, or client impersonation.
  - NEVER assume Codex CLI quota maps 1:1 to OpenCode's native ChatGPT auth; treat quota signals defensively with configurable reserves.
  - Prefer local classification; external classifiers (e.g., Jev/System One) must remain disabled unless explicitly opted in.
  - Disable unrelated features (`autoMode` permission automation, `context.toolOutput`, `context.capabilities`, `routing.agents`) by default.
  - Metered fallback (e.g., OpenRouter paid models) must be disabled by default and fail conservatively if spending caps cannot be enforced.

## Development Workflow & Phased Execution

Work proceeds strictly phase-by-phase. **Stop at the end of every phase and await explicit user approval before starting the next.**

- **Phase 0**: Investigation & planning — architecture, `AGENTS.md`, `.agent/STATE.md`.
- **Phase 1**: Minimal deterministic routing across explicit OpenAI, Antigravity ACP, and Copilot models; Auto persistence & manual override handling.
- **Phase 2**: `opencode-quota` JSON export integration (`quota-export.json` v3), multi-window/reset handling, `google-agy` model-scoped buckets, staleness/unavailable states, reserves.
- **Phase 3**: Intelligent selection (local task classification, capability profiles, reasoning effort, context limits, quota pressure relative to reset time, session stickiness).
- **Phase 4**: Optional free-model & OpenRouter metered fallback (disabled by default), conservative spending caps, cooldowns, bounded retries, loop/recursion guards.
- **Phase 5**: Integration tests, diagnostics/explanations, docs, live Desktop/WSL2 validation, upstream-friendly packaging.

## Architecture Notes

- **Entry & V2 Adapter**: `index.ts` exports both V2 (`Plugin.define` -> `src/v2.ts`) and V1 (`src/v1.ts`). The Phase 1 V2 adapter targets `@opencode/plugin` 2.5.1 and uses `src/v2-auto.ts`. V1 retains its legacy options and behavior.
- **Cross-provider switching**: `experimental.model.resolve` in OpenCode v2 is same-provider only. Auto switches through `ctx.session.switchModel` during prompt admission and retains an eligible incumbent.
- **Auto persistence across turns**: The native picker displays the effective real model. Auto persists the last successful routed ref and selection time via `ctx.storage`; a different actual ref or an observed selection away clears ownership. `/auto-off` pins the exact current ref because same-ref selection is a host no-op.
- **Quota gate**: `src/quota/opencode-export.ts` parses Quota export v3 from the OpenCode server's XDG cache path or `routing.models.quota.exportPath`. Every applicable inference window must clear its reserve. Missing, invalid, partial, errored, unmatched, or stale data is never read as free capacity; only an explicit quota row with value `Unlimited` is unrestricted. Antigravity quota is family-scoped (`gemini` vs `claude_gpt`); repeated account rows are conservatively combined. Codex/OpenAI has a 25% default reserve because it may not map exactly to ChatGPT's current OpenCode entitlement. No provider credentials or refresh APIs are accessed.
- **Antigravity ACP (`antigravity-acp`)**:
  - `opencode-antigravity-acp` already runs `sanitizeForAcpModel` / `sanitizeForNonAcpModel` in `session.hook("context")` and clears `input.system = []` for ACP turns.
  - It sets `time.released = 0`, `cost = []`, and uses `aisdk:antigravity-acp` (not an OpenCode OAuth credential in `ctx.integration.connection`), so OAuth-gating must not reject `antigravity-acp`.
  - It registers a provider-scoped `retry` hook (`{ providerID: "antigravity-acp" }`) that may set `decision = { retry: false }`; failover must bound attempts and coordinate cleanly.
- **Commands & Testing**:
  - Typecheck: `npm run typecheck` (`tsc -p tsconfig.json --noEmit`)
  - Tests: `npm test` (`tsx --test test/*.test.ts`)
  - Combined: `npm run check`
  - Use mocked responses and recorded fixtures in tests; do not generate unnecessary live inference requests.
- **Global config safety**: Never modify `~/.config/opencode/` or global plugins without explicit user approval. Keep `.agent/STATE.md` updated at the end of every phase or task.
