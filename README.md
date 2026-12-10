# opencode-classifier-plugin

## Auto routing for OpenCode V2

On **OpenCode 2.5.1+**, configure `routing.models` in
[`opencode.example.jsonc`](opencode.example.jsonc). For a local checkout, use
`"package": "./path/to/opencode-classifier-plugin"` relative to the project
configuration file. You can list explicit `provider/model` or
`provider/model#variant` entries in `candidates`, use provider wildcards
(`"openai/*"`, `"*"`), or set `"discover": true` to discover all eligible
subscription models and reasoning variants directly from OpenCode's live
catalog.

Select **Model Router → Auto** in the picker. On each routed prompt, Auto:
1. Classifies the prompt and active session context locally and deterministically
   (`classifier: "local"` by default; no external inference or classifier calls)
   for complexity, coding/research signals, reasoning effort, context size, and
   tool/vision needs.
2. Enforces Phase 2 quota eligibility and provider connection checks as hard
   constraints, then scores eligible models by quality tier, task capability fit,
   pace-adjusted quota pressure across simultaneous windows, expiring capacity
   near reset, speed fit (for fast tasks), and session stickiness.
3. Applies configurable switching hysteresis (`stickiness.switchThreshold`),
   context reprocessing/cache-loss friction (`stickiness.cacheFriction`), and
   extra Antigravity ACP handoff friction (`stickiness.acpSwitchPenalty`),
   while allowing same-model effort variant changes without cross-provider
   switching.
4. Stores structured routing explanations locally per session (including
   candidate scores, score breakdowns, exclusions, effort, quota pressure, and
   stickiness) and logs them when tracing is enabled.

Model capability profiles come from curated entries, OpenCode's local
`models.json` (`models.dev`) cache, live catalog metadata, measured step
throughput, and optional user overrides in `routing.models.profiles` (keyed by
`provider/model`, model ID, canonical ID, or glob).

The picker shows the model doing the work; Auto stays active across turns and
backend restarts. Pick another model or variant to leave Auto. Use `/auto-off`
to keep the exact model and variant already in use, or pick **Auto** again to
resume routing.

Configure only models covered by your subscription. Auto accepts `openai`
and `github-copilot` with active OAuth sign-ins, and `antigravity-acp` from the
official ACP bridge. The bridge owns its login; if it is configured to use a
metered API key or Agent Platform, leave it out of your Auto list. OAuth
connection metadata does not establish a provider's allowance or overage
settings.

The quota integration makes no classifier calls, provider quota requests, or
credential reads. It reads OpenCode Quota's existing local JSON export. Before using Auto,
enable **Quota file (JSON)** in the Quota plugin settings (`system.exportFile:
true`). That plugin writes `quota-export.json` as snapshots update; it does not
poll because Auto reads it. If the file is absent, invalid, too old, incomplete,
or has no applicable quota row, Auto skips that candidate. If no candidate has
known safe capacity, admission fails without changing the model; manual model
selection remains available.

The default export path is `$XDG_CACHE_HOME/opencode/quota-export.json` (or
`~/.cache/opencode/quota-export.json`) in the OpenCode server environment. The
router reads Quota's `opencode-quota/settings.jsonc` to discover an optional
`system.exportPath`; `routing.models.quota.exportPath` can override it. This
settings read is local and read-only. The default maximum age is 900 seconds.
The normal reserve is 10%; OpenAI/Codex has a separate default 25% reserve
because its reading is only a proxy for ChatGPT subscription capacity. Override
reserves with fractions in `routing.models.quota.reserves` (for example,
`{ "openai": 0.35, "copilot": 0.15 }`).

Quota provider mappings default to `openai` → `openai`, `antigravity-acp` →
`google-agy`, and `github-copilot` → `copilot`. Use
`routing.models.quota.providers` to map another runtime provider ID to an export
provider ID (`routing.models.providerPools` is a V2 fallback), or
`routing.models.providerAliases` to identify a runtime alias.
Antigravity Gemini and Claude/GPT models use their respective shared family
windows. Every applicable window must clear the reserve; the most constrained
window governs. Reset timestamps are retained and already-passed resets make a
snapshot stale. Repeated account rows are combined conservatively by applying
every reported quota window.

Only an explicit quota row whose value is `Unlimited` is treated as genuinely
unrestricted. Missing rows, balance/usage rows, provider errors, and partial
snapshots are not unlimited. `routing.models.quota.enabled: false` fails closed
for Auto rather than bypassing quota checks. Codex/ChatGPT usage is never
assumed to match exactly.

### Fallback routing, failover, and spending controls

Auto always prefers eligible subscription models first. Optional fallback tiers
are disabled by default and never enabled implicitly when subscription quota is
unavailable:

- **Free fallback (`routing.models.fallback.free.enabled: true`)**: Discovers
  genuinely free models from the live catalog (OpenRouter `:free` tiers, native
  `opencode`/`opencode-zen` models with explicit zero-cost pricing or `-free`
  suffix, active `experimental.promotion.factor === 0` windows, or explicit
  `fallback.free.models` entries). Empty `cost: []` arrays or unverified zero
  prices on paid providers are never assumed to be free.
- **OpenRouter metered fallback (`routing.models.fallback.openrouter.enabled: true`)**:
  Strictly opt-in and supports explicit OpenRouter models as well as OpenRouter's
  native router (`openrouter/auto` when `allowAutoRouter: true`). Paid OpenRouter
  fallback fails closed unless `routing.models.spending.enabled: true` with a
  positive `maxSpendUsd` budget **and** the user approves the specific request.
- **Mandatory per-request spending authorization**: Subscription models (with
  verified OAuth/ACP + quota) and verified free models may be selected
  automatically. Any potentially billable provider (OpenRouter paid models or
  any non-subscription/non-free provider) requires explicit single-request user
  confirmation via OpenCode's native `session.form` before dispatch, showing the
  proposed provider/model, estimated cost, remaining budget, and fallback reason.
  Approval defaults to denied if cancelled, declined, timed out, or unavailable,
  and is never persisted across turns.
- **Spending controls (`routing.models.spending`)**: Combines local cumulative
  spend accounting, per-session in-flight reservations, and OpenRouter's
  allowance row from `quota-export.json` (`providers.openrouter`), failing closed
  when external allowance data is stale, errored, or missing (when
  `requireExportAllowance: true`). Paid models with incomplete pricing (such as
  `openrouter/auto`) reserve `conservativeUnpricedUsd`. **Note:** Plugin
  spending controls are locally estimated guardrails based on token forecasts
  and cached export snapshots—they do not replace provider-enforced hard caps
  (such as an OpenRouter API key credit limit configured in OpenRouter).
- **Bounded failover & cooldowns (`routing.models.failover`)**: On `retry` hooks
  for Auto-routed models, classifies errors (`quota_exhausted`, `rate_limit`,
  `auth`, `network`, `invalid_request`, `aborted`), applies scoped cooldowns
  (shared quota pool, provider, or model) honoring provider `retryAfterMs` /
  reset timestamps, excludes already-visited models, bounds retries per turn
  (`maxRetries: 2`), and refuses blind replay if the current turn already
  executed tool calls or emitted substantial partial output. Manual model
  selections are never intercepted.

### Diagnostic commands (no inference, no model switch)

- `/auto-status`: Inspect whether Auto mode is active or manual, current model
  and variant, discovered candidates, quota status and reserves, active
  cooldowns, fallback/spending settings, and the latest routing summary.
- `/router-explain`: Explain the most recent routing decision in plain terms,
  including score breakdown, classification signals, candidate rankings,
  exclusions, and stickiness/ACP switch friction.
- `/router-dry-run <prompt>`: Evaluate routing for a sample prompt locally
  without submitting an inference turn, modifying the session model, or
  reserving spending.
- `/auto-off`: Leave Auto mode while keeping the exact current model and variant.

On OpenCode Desktop and Web, `/auto-status`, `/router-explain`, and
`/router-dry-run` wait for any active turn to become idle (`session.wait`) and
post their Markdown report into the chat via `session.prompt` with
`delivery: "steer"` and `resume: false` (the same delivery path used by
`@slkiser/opencode-quota`, because OpenCode Desktop 2.5.1 renders
`session.synthetic` only as a collapsed single-line notice under `Updates`
without the report body). The plugin filters these tagged report messages out
of `prompt`, `context`, `compaction`, `generate`, and `title` hooks so they
never trigger inference, model switching, or session titling.

**Note on Desktop 2.5.1 sidebar indicator (`resume: false`):** OpenCode
Desktop 2.5.1 counts non-`synthetic` items waiting in the session inbox as
`busy`, so the sidebar activity indicator can stay spinning after a diagnostic
report is displayed until you send your next message (which drains the inbox
item without sending the report to the model). The OpenCode server session
itself is idle and no model turn is running.

### WSL2 Backend & Windows Desktop Installation

OpenCode Desktop currently cannot load third-party GUI plugins from a remote
WSL2 server. This plugin **does not require any GUI plugin**: all routing,
virtual model registration (`Model Router → Auto`), slash commands, and
`session.form` confirmations run natively on the WSL2 backend using standard V2
primitives, and the standalone Windows Desktop client displays them natively.

1. **WSL2 backend plugin installation**: Add the plugin entry from
   [`opencode.example.jsonc`](opencode.example.jsonc) to your WSL2 OpenCode
   config (for example `~/.config/opencode/opencode.jsonc` or project
   `opencode.jsonc`), pointing `"package"` at your local checkout path inside
   WSL2 (e.g. `"/home/<user>/Agent-Stuff/opencode-classifier-plugin"`).
2. **Enable OpenCode Quota JSON export**: In your WSL2 OpenCode Quota settings
   (`~/.config/opencode/opencode-quota/settings.jsonc`), ensure
   `"system": { "exportFile": true }` is enabled so OpenCode Quota writes
   `~/.cache/opencode/quota-export.json` (schema v3).
3. **Verify without spending quota**: Restart or reload your WSL2 OpenCode
   backend, connect from Windows Desktop, select **Model Router → Auto** in the
   picker, and run `/auto-status` followed by `/router-dry-run Fix typo in README`.
   Confirm `Quota Export: readable`, your `openai` / `antigravity-acp` /
   `github-copilot` candidates appear with valid quota states, and the dry-run
   picks an expected target without switching models or calling inference.

### Minimal Live Validation Sequence (Low Quota Impact)

Once installed and verified via `/auto-status` and `/router-dry-run`:
1. **Simple Auto routing**: Select **Model Router → Auto** and send a tiny
   prompt (`Reply with OK only`). Confirm the picker updates to a real model and
   `/router-explain` shows `complexity=fast` and `source=local`.
2. **Stickiness & context continuity**: Send a follow-up question in the same
   session (`What did you just reply?`). Confirm the session stays on the
   incumbent model (`[sticky]`) with unified conversation history.
3. **Manual override & `/auto-off`**: Switch manually to another model in the
   picker and send `Reply with OK2`; confirm Auto does not override your pick.
   Switch back to **Auto**, trigger one turn, run `/auto-off`, and confirm the
   exact model/variant remains pinned without Auto switching away.
4. **Quota-based exclusion check**: Inspect `/auto-status` after a window drops
   at or below its reserve (or temporarily set a high test reserve in
   `routing.models.quota.reserves`) and run `/router-dry-run` to confirm the
   reserved provider is excluded cleanly before dispatching any turn.

Permission automation, agent routing and context filtering are off by default on
V2. To use one of those legacy features, set `decision.enabled: true` and
explicitly enable that feature. Auto can be disabled independently with
`routing.models.enabled: false`.

## Legacy Jev routing for OpenCode 1.18

The following model-routing settings and examples cover the compatibility
adapter for **OpenCode 1.18 (>= 1.18.29)**. The Jev settings also apply to the
optional V2 features described above.

## Features and switches

Every feature is on or off from the plugin options. Related features share a
group; the group switch turns all of them off, and each feature keeps its own
switch.

| Group | Feature | Switch | V1 default |
|---|---|---|---|
| `routing` | Subscription model routing (Auto (Jev), quota) | `routing.models.enabled` | on |
| `routing` | Agent routing by domain | `routing.agents.enabled` | off |
| `autoMode` | Permission Auto Mode | `autoMode.enabled` | on |
| `context` | Large tool-output filtering | `context.toolOutput.enabled` | on |
| `context` | Skill and MCP selection (V2 only) | `context.capabilities.enabled` | unavailable |

`routing.enabled` and `context.enabled` are the group switches (default on).
Debug logging is separate: see [Debug log](#debug-log).

```json
{
  "routing": { "enabled": false },
  "autoMode": { "enabled": false },
  "context": { "enabled": false }
}
```

turns everything off.

## Supported OpenCode API

One package serves both runtimes from a single default export:

```text
V2 (>= 2.5.1):  id + setup()   via @opencode/plugin
V1 (>= 1.18.29): server()    via @opencode-ai/plugin
```

On V2 the plugin uses native primitives (`permission.hook("evaluate")`,
`session.hook("prompt"/"context")`, `session.switchModel`/`switchAgent`,
`provider.transform`). On V1 it uses the classic hooks (`permission.ask`,
`chat.message`, `event`, the experimental transforms) plus the SDK reply
workaround. Pure decision logic (Jev client, classifier, permission policy,
context filter) is shared.

If your installed OpenCode reports a 1.18 version, you do not need to install a different binary for this plugin:

```bash
opencode --version
```

## Legacy V1 selectable model router

For OpenCode 1.18, the plugin injects a custom provider into the merged configuration during the `config` hook.

It appears in `/models` as:

```text
jev model router
  Auto (Jev)
```

Technical reference:

```text
jev-model-router/auto
```

The provider uses an intentionally unreachable placeholder endpoint. It is never supposed to receive an inference request.

Routing is zero-config: there are no configured execution models. When `jev-model-router/auto` is selected, the plugin classifies the request with Jev, discovers the models offered by the user's subscriptions from the host catalog, checks their live quota through the `ai-usagebar` CLI, and picks one model plus a reasoning effort for the task.

On OpenCode 1.18, OpenCode creates the user turn using that selected model. Before the turn is saved, the plugin's `chat.message` hook rewrites **only that turn's saved model** to the routed model:

```text
UI/session selection
jev-model-router/auto
        |
        v
chat.message
        |
        v
Jev classification
        |
        v
subscription routing pipeline
(model + reasoning effort)
        |
        v
saved user turn uses real model
        |
        v
OpenCode agent loop runs real model
```

OpenCode 1.18 has one UI limitation: after the routed user message is saved, the TUI restores its visible picker from that message and therefore displays the real routed model rather than `jev-model-router/auto`.

Sticky routing is built in on 1.18. The plugin remembers that the router was activated and the last model it selected. If the next prompt arrives with exactly that routed model selected, the plugin treats it as the TUI's automatic restoration and routes again. Selecting a **different** real model disables sticky router mode.

Because OpenCode 1.18 does not expose a public "set selected model" API to plugins, sticky mode cannot distinguish the user deliberately re-selecting the exact same real model that the router just chose. To disable sticky routing in that edge case, select a different real model first.

If you manually select a different real model, for example:

```text
opencode-go/gpt-5.6-luna
```

the next user turn disables model routing and your explicit model selection wins.

## How Auto (Jev) picks a model

Every routed prompt runs through the same pipeline, in this order:

1. **Subscription proof.** Only models served by a provider associated with a subscription that `ai-usagebar` currently reports are candidates (see "Subscription routes" below). A provider that matches no active subscription, or that the user blacklisted, never enters the candidate set, whatever its quota or quality.
2. **Capability and quality floor.** The model must support the tools and vision the task needs, hold the estimated prompt, and its quality tier (economy/balanced/advanced, curated or derived) must meet the floor derived from the Jev signals. Required quality is never traded for spare quota.
3. **Quota, worst window.** Every inference window of the model's quota pool is checked and the worst one decides; the safety margin is held back. An exhausted pool is skipped entirely.
4. **Estimated burn.** The task's forecast cost is computed from per-token rates (host, curated or models.dev list price) and the effort gear, so two models sharing one pool are compared by the share of the window they would actually consume.
5. **Score.** Quality surplus above the floor, minus quota pressure, estimated burn, a penalty for unknown quota, a preference for preserving the tightest pool, and an extra penalty when the task is predicted to cross the safety margin. Quick mechanical tasks (the economy tier) additionally reward faster models, using throughput measured from real turns; that speed term is the smallest in the policy, so it breaks ties without ever outvoting quota or quality. The highest score wins; every rejection carries a readable reason.

### Quota reading rules

- All inference windows matter: the worst window decides. A pool at 4% on its 5-hour window but 94% on the weekly window is pressured.
- Headroom is pace-adjusted for scoring: the remaining share is divided by the share of the window's time still left, capped at 1. 51% left on a monthly window with 63% of the month to go scores 0.81, while 23% used on a weekly window that resets in two days scores 1, so windows of different lengths compare fairly. Exhaustion still uses the raw percentage.
- Some vendors meter model categories separately. Cursor's "Cursor Models" window meters only its own models (`default`/Auto and `composer-*`) and "Other Models" every third-party model, so an exhausted third-party bucket does not block Composer.
- MCP tool quotas are visible in the report but never gate model routing.
- Unknown quota is never treated as free: an unreadable pool gets neutral headroom and a scoring penalty, not a green light.
- A missing percentage (`null`) is never read as zero. Unknown means unknown.

## Subscription routes

Nothing in the plugin names a plan. Subscriptions are discovered on every
quota refresh:

1. **Which subscriptions exist** comes from `ai-usagebar usage --json`. An
   entry counts only when it is readable and reports at least one time-windowed
   quota (5-hour, weekly, monthly). Credit balances (pay-as-you-go), failed
   readings and vendors switched off in `ai-usagebar` are not subscriptions.
   Cancel a plan and switch its vendor off in `ai-usagebar`, and it stops being
   routed — no plugin change needed.
2. **Which provider spends which subscription** is matched per provider, in
   this order:
   - an explicit `routing.models.providerPools` entry (`{ "my-proxy": "anthropic" }`);
   - the provider ID contains the vendor ID (`zai-coding-plan` → `zai`,
     `kimi-code-plan-global` → `kimi`, `github-copilot` → `copilot`). A custom
     provider that does not carry its vendor's name is read through its
     `routing.models.providerAliases` entry (`{ "my-glm": "zai-coding-plan" }`), or
     placed directly with `routing.models.providerPools`.

   A provider that matches neither is never routed.
3. **OAuth proof.** When `ai-usagebar vendors --json` says a vendor
   authenticates by OAuth (ChatGPT/Codex, Claude, Copilot), its providers must
   show an OAuth connection: the same provider with an API key is metered and
   is excluded. An unknown kind fails closed to "requires OAuth".
4. **Blacklist.** `routing.models.exclude` removes providers (`corp-proxy`) or
   single models (`zai-coding-plan/glm-5.3-flash`, `*` wildcards allowed) before
   anything else runs. Use it for accounts that must never be spent, such as a
   company subscription.

Several providers matched to one vendor share that vendor's quota pool.

## Model profiles

Each candidate needs a quality tier, capability estimates, a burn rate and a
speed. They come from, in order of precedence:

1. **Curated rows** in `src/routing/curated-models.ts`, keyed by model rather
   than by provider: every provider serving `glm-5.3` (including
   `zai-org/glm-5.3-maas` or `glm-5.3@default` spellings) gets the same row.
   Tiers are calibrated on DeepSWE v1.1 first, then the Artificial Analysis
   Intelligence Index, SWE-bench Pro and Terminal-Bench; each row cites its
   evidence and the vendor's list price as its burn rate.
2. **Derived profiles** for every other model, built from the host catalog and
   the models.dev cache OpenCode keeps at `~/.cache/opencode/models.json`
   (`routing.models.referenceCatalog` overrides the path). The model's list price —
   the median across providers that sell the same model ID, then its family —
   drives capability on a log scale and the burn rate. Only a reasoning model
   priced by its own ID can be derived as `advanced`; models older than about
   18 months drop one tier. `-highspeed`/`-turbo`/`-fast` serving tiers inherit
   their base model's price.

Older releases of a model line are not curated and are never routed while a
newer release is available from any provider (`src/routing/supersede.ts`):
`glm-5.2` drops out when `glm-5.3` is in the catalog, and comes back on its own
if the newer model disappears.

Plan terms (allowances, quota windows) are not curated: every plan is compared
through the percentage pressure its live quota reports.

## Quality floor and reasoning effort

The quality floor (economy/balanced/advanced) is derived from the Jev signals.
The floor is relaxed one band before routing ever fails, but the
subscription-only invariant is never relaxed: when no subscription model can
serve the task, the plugin refuses to pick a pay-as-you-go model and says so
instead of falling through to one.

The reasoning effort is picked as a variant the model actually exposes — the
ladder walks down from the allowed effort, never up, and no variant ID is ever
synthesized. When a model's only exposed gear is more expensive than the task
allows, the host runs its own default gear, which is invisible to the plugin;
in that case cost estimation is conservative and the task is priced at the
model's most expensive published gear.

The fast/normal/deep tier names of the previous fixed-model router survive only
as Jev complexity signals; they no longer name model slots.

## Routing configuration

Routing needs no configuration at all. Every field below is optional, and an
empty `routing` block is a valid, working configuration:

```jsonc
{
  "routing": {
    "enabled": true,                // group switch: false also turns off agent routing
    "models": {
      "enabled": true,              // default true
      "safetyMargin": 0.10,         // 0..0.9, share of a quota window the router refuses to spend
      "exclude": ["corp-proxy"],    // providers or provider/model patterns never routed
      "providerPools": {},          // provider ID -> ai-usagebar vendor ID, when matching needs help
      "providerAliases": {},        // provider ID -> provider ID it stands for (subscription matching)
      "referenceCatalog": "~/.cache/opencode/models.json", // models.dev cache for derived profiles
      "quota": {
        "enabled": true,            // default true
        "binary": "ai-usagebar",    // quota reporter CLI
        "args": ["usage", "--json"],
        "vendorArgs": ["vendors", "--json"],
        "timeoutMs": 8000,
        "refreshSeconds": 120
      },
      "thresholds": { "fastChoice": 0.72, "deepChoice": 0.58, "deepReasoning": 0.72, "highRisk": 0.72 }
    }
  }
}
```

Out-of-range numbers are clamped instead of rejected.

The previous `router` block (`models`, `efforts`, `fallbackTier`, `sticky`) no
longer exists. Remove it from existing configs: `resolveOptions` does not read
it, and a leftover block is silently ignored.

Default thresholds:

```json
{
  "thresholds": {
    "fastChoice": 0.72,
    "deepChoice": 0.58,
    "deepReasoning": 0.72,
    "highRisk": 0.72
  }
}
```

Policy:

- confident simple/low-risk task -> `economy` floor;
- strong deep-complexity, deep-reasoning, or high-risk signal -> `advanced` floor;
- otherwise -> `balanced` floor;
- Jev unavailable -> `balanced` floor.

The same signals set the reasoning-effort ceiling for the task.

Routing requires the `ai-usagebar` CLI on `PATH`: it is the source of truth
for which subscriptions exist. Without it no subscription is known and the
plugin asks for a manual model pick instead of guessing. After the first
successful reading, a failed refresh keeps the last known subscriptions with
unknown quota, which is penalized in scoring but never blocks routing.

OpenCode 1.x publishes no connections to plugins, so on V1 OAuth-bound
subscriptions are excluded.

## Installation

After publishing:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    ["opencode-classifier-plugin", {}]
  ]
}
```

OpenCode 1.18 uses the **singular** `plugin` field. For V2, use the
[Auto routing configuration above](#auto-routing-for-opencode-v2).

Plugin entries may be strings or `[package, options]` tuples. This plugin uses the tuple form because its policy configuration is supplied as plugin options.

A full example is provided in:

```text
opencode.example.json
```

Restart OpenCode after changing the plugin configuration.

## Jev / System One authentication

Default decision endpoint:

```text
https://opencode.ai/zen/v1/systemone
```

Default classifier:

```text
jev-1.13-free
```

The OpenCode 1.18 public plugin API does not expose a supported method for reading provider secrets that were stored by `/connect`.

Therefore the classifier credential is resolved in this order:

1. `decision.apiKey`;
2. environment variable configured by `decision.apiKeyEnv`.

Default:

```text
OPENCODE_API_KEY
```

Recommended:

```bash
export OPENCODE_API_KEY="your-opencode-zen-key"
opencode
```

Do not commit an API key into `opencode.json`.

If you use a local or otherwise unauthenticated System One-compatible endpoint:

```json
{
  "decision": {
    "endpoint": "http://127.0.0.1:8000/v1/systemone",
    "model": "jev-local",
    "requireAuth": false
  }
}
```

## Decision provider configuration

```json
{
  "decision": {
    "endpoint": "https://opencode.ai/zen/v1/systemone",
    "model": "jev-1.13-free",
    "apiKeyEnv": "OPENCODE_API_KEY",
    "requireAuth": true,
    "timeoutMs": 8000,
    "retries": 1
  }
}
```

The System One client:

- supports `noul`, `choice`, and score responses used by the plugin;
- validates that every requested answer exists;
- creates a fresh timeout/AbortController for each attempt;
- retries network errors, timeouts, HTTP 408, HTTP 429, and HTTP 5xx;
- does not automatically retry definitive HTTP 4xx responses.

## Permission Auto Mode

OpenCode 1.18 emits real pending requests as `permission.asked` events. The
plugin observes that host event and replies through the matching server endpoint
before the user responds.

The plugin classifies each request and then:

- Jev/local policy says **allow** -> sends `once`;
- Jev classifies a request as high-risk -> does not reply, so a human can approve or reject it;
- policy says **ask** -> does not reply, so the normal OpenCode permission UI remains in control;
- classifier unavailable -> does not reply, so the user is asked.

An OpenCode permission configured as `allow` or `deny` is final. Auto Mode is
only invoked for requests that resolve to `ask`; explicit effects are preserved
without contacting Jev. Before Jev evaluates an unresolved shell request, Auto
Mode applies command boundaries. This mirrors Claude Code's documented
precedence for explicit rules: a matching `deny` rule escalates to human
approval, a matching `ask` rule keeps the host permission prompt, and Jev
classifies only requests that remain. Commands that attempt critical system
destruction, such as `rm -rf /`, filesystem formatting, power control, or
writing directly to `/dev`, always require human approval. Auto Mode never
denies: it either approves or leaves the request for the user to approve.

`commandRules` accepts exact command strings or a single trailing `*` prefix. For example, `git push *` matches both `git push` and `git push origin main`; it does not match `git -C repo push`. Use specific rules rather than broad shell wildcards. Only `commandRules.deny` is a final rejection; a Jev high-risk classification never prevents a human from approving the pending request.

Do not enable OpenCode's separate blanket auto-accept mode if you want Jev to make these decisions; blanket auto-accept can answer the request before the classifier.

`autoMode.onError: "ask"` changes the legacy hook fallback to `ask`. With the
real 1.18 event flow, both `ask` and `preserve` leave the pending host request
unanswered: the event contains no prior policy result to preserve, and replying
would be fail-open. Use `ask` in OpenCode 1.18 configurations.

Signals include:

- read-only;
- modifies project;
- outside workspace;
- destructive;
- reversible;
- changes VCS history;
- executes downloaded code;
- external side effect;
- sensitive data;
- privilege escalation.

Example:

```json
{
  "autoMode": {
    "enabled": true,
    "onError": "ask",
    "commandRules": {
      "ask": [
        "git push *",
        "npm publish"
      ],
      "deny": [
        "git push --force *"
      ]
    },
    "allowReversibleProjectChanges": true,
    "denyHighRisk": false,
    "thresholds": {
      "autoAllow": 0.8,
      "projectChange": 0.6,
      "reversibleAllow": 0.88,
      "riskAsk": 0.45,
      "deny": 0.65
    }
  }
}
```

The external Claude Code classifier is not public, so exact model-level parity is not possible. This plugin implements its documented, observable contract through deterministic rule precedence, protected destructive commands, Jev classification, and fail-closed fallback to the normal OpenCode prompt.

Configure potentially sensitive actions as `ask` if you want Jev Auto Mode to
evaluate them. Explicit OpenCode `allow` and `deny` effects are never converted
to another effect.

## Agent routing

Agent routing lives in the routing group next to model routing. It has its
own switch and works with or without model routing; `routing.enabled: false`
turns both off.

```json
{
  "routing": {
    "agents": {
      "enabled": true,
      "minimumProbability": 0.85,
      "byDomain": {
        "frontend": "frontend",
        "backend": "backend",
        "database": "database",
        "security": "security"
      }
    }
  }
}
```

The classifier mutates the current user turn's `agent` before OpenCode saves it. The configured values must match real OpenCode agent names.

This continues to work when a normal real model is manually selected.

## Context filtering

OpenCode 1.18 calls `experimental.chat.messages.transform` before converting persisted messages into the provider request.

The plugin:

1. makes a structural copy of the request messages;
2. finds large completed tool outputs in `ToolPart.state.output`;
3. divides them into bounded chunks;
4. asks Jev which chunks are relevant;
5. removes low-relevance processed chunks only from the copied request;
6. assigns the copied request back to the hook output.

Persisted session history is not modified.

```json
{
  "context": {
    "toolOutput": {
      "enabled": true,
      "minChars": 12000,
      "chunkChars": 2500,
      "minimumCandidates": 6,
      "maxCandidates": 24,
      "maxBatches": 4,
      "relevantAt": 0.52
    }
  }
}
```

Tool-output filtering and skill and MCP selection form the context group;
`context.enabled: false` turns both off.

Any unprocessed tail beyond the configured batch cap is preserved.

Filtering failure preserves the original request context.

A bounded in-memory cache avoids sending the same task/output combination to Jev repeatedly during the same OpenCode process.

## Skill and MCP selection

OpenCode V2 describes every skill (`<available_skills>`) and every MCP or
plugin tool namespace (the Code Mode catalog behind `execute`) in the system
prompt of every model request. With dozens of skills that is most of the
instruction tokens. Harness tools (`read`, `edit`, `shell`, `skill`,
`execute`, ...) are not touched.

In `session.hook("context")` the plugin:

1. reads the skills, tool namespaces, and `<mcp_instructions>` server blocks
   from the Code Mode system part;
2. asks Jev, once per user prompt, which of them may be relevant to the task
   (one independent relevance question each, in parallel batches bounded by
   `privacy.maxStateChars`, so multiple skills and namespaces can be selected
   together for the model to choose from);
3. rewrites that part for the outgoing request only.

What Jev does not select stays reachable:

- a hidden namespace (and its `<mcp_instructions><server>` block) is left out,
  and the catalog switches to the host's own "partial" wording, so the model
  can still find its tools with `search(...)` inside `execute`;
- hidden skills collapse into one line of IDs, which the skill tool still
  loads.

Selections accumulate for the session: a skill picked once stays described,
so the system prompt only changes when something new is needed and the
provider's prompt cache stays warm. A Jev failure keeps the full catalog for
that prompt. The rewrite never touches persisted history.

```json
{
  "context": {
    "capabilities": {
      "enabled": true,
      "relevantAt": 0.4,
      "alwaysInclude": {
        "skills": [],
        "namespaces": ["opencode"]
      }
    }
  }
}
```

`alwaysInclude` entries are never sent to Jev and are always described. The
`opencode` namespace holds harness tools (sessions, models, MCP resources),
so it is pinned by default. Mid-session catalog changes the host sends as
messages (`The available skills have changed...`) are not narrowed.

## Failure triage, loop controller, and post-action verification

These features were removed. The plugin no longer observes tool results, classifies failures, maintains a per-task loop state machine, blocks tool execution, or gates mutations behind verification. It provides routing, permission Auto Mode, and context filtering only.

## Privacy

Default:

```json
{
  "privacy": {
    "maxStateChars": 24000,
    "maxPromptChars": 8000,
    "maxEvidenceChars": 12000,
    "maxResourceChars": 4000,
    "includePermissionMetadata": false
  }
}
```

The plugin does not proactively send the entire repository or entire conversation to Jev.

Potentially transmitted data:

- bounded current prompt for routing;
- permission action and patterns;
- permission metadata only when explicitly enabled;
- bounded failure evidence;
- bounded validation evidence;
- bounded chunks of large tool output selected for relevance classification;
- skill descriptions and Code Mode namespace listings, for skill and MCP
  selection.

For zero external classifier traffic, point `decision.endpoint` at a local System One-compatible service.

## Debug log

Trace lines (routing decisions, capability narrowing, failover) are written
only when a log file is enabled, in this order:

1. `logFile` in the plugin options (`~/` is expanded);
2. the `OPENCODE_CLASSIFIER_LOG` environment variable;
3. `$XDG_STATE_HOME/opencode/opencode-classifier-plugin.log` (default
   `~/.local/state/...`) while `debug` is `true`.

The file and its directory are created private to the user. `debug: true` also
mirrors trace lines to stderr.

```json
{
  "debug": false,
  "logFile": "~/.local/state/opencode/opencode-classifier-plugin.log"
}
```

## Complete configuration

See:

```text
opencode.example.json    (V1 tuple form)
opencode.example.jsonc   (V2 object form)
```

The examples leave agent routing disabled because agent names are project-specific.

## Local development

```bash
npm install
npm run typecheck
npm test
npm run check
npm run pack:check
```

For a local OpenCode 1.18 smoke test, use a file plugin reference:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    [
      "file:///absolute/path/to/opencode-classifier-plugin",
      {}
    ]
  ]
}
```

Then start OpenCode with the classifier credential available:

```bash
export OPENCODE_API_KEY="..."
opencode
```

Run:

```text
/models
```

and select:

```text
jev model router / Auto (Jev)
```

## Publishing to npm

The package is not yet ready for public publication. Complete the remaining real-host smoke tests for model tiers/sticky override and agent routing before publishing.

```bash
npm login
npm run check
npm run pack:check
npm publish --access public
```

`prepublishOnly` runs both `npm run check` and `npm run pack:check`.

## Package layout

```text
opencode-classifier-plugin/
├── index.ts
├── src/
│   ├── v1.ts
│   ├── v2.ts
│   ├── v2-auto.ts
│   ├── v2-discovery.ts
│   ├── v2-route.ts
│   ├── v2-failover.ts
│   ├── v2-speed.ts
│   ├── v2-capabilities.ts
│   ├── types.ts
│   ├── config.ts
│   ├── jev.ts
│   ├── classifier.ts
│   ├── permission.ts
│   ├── context.ts
│   ├── runtime.ts
│   ├── trace.ts
│   ├── capabilities/
│   │   ├── catalog.ts
│   │   ├── judge.ts
│   │   └── selection.ts
│   ├── routing/
│   │   ├── contracts.ts
│   │   ├── subscriptions.ts
│   │   ├── exclude.ts
│   │   ├── assemble.ts
│   │   ├── catalog.ts
│   │   ├── reference.ts
│   │   ├── derive.ts
│   │   ├── model-id.ts
│   │   ├── curated-models.ts
│   │   ├── profiles.ts
│   │   ├── supersede.ts
│   │   ├── profile-source.ts
│   │   ├── speed.ts
│   │   ├── health.ts
│   │   ├── pace.ts
│   │   ├── estimate.ts
│   │   └── select.ts
│   └── quota/
│       ├── usagebar.ts
│       └── ledger.ts
├── test/
│   ├── capabilities.test.ts
│   ├── core.test.ts
│   ├── failover.test.ts
│   ├── profiles.test.ts
│   ├── quota.test.ts
│   ├── subscriptions.test.ts
│   ├── trace.test.ts
│   ├── routing.test.ts
│   ├── v2.test.ts
│   └── package.test.ts
├── opencode.example.json
├── opencode.example.jsonc
├── package.json
├── tsconfig.json
├── LICENSE
└── README.md
```

## Compatibility notes

- Target runtimes: OpenCode **V2 (>= 2.5.1)** and OpenCode
  **V1 (>= 1.18.29)**. Older V1 releases expect function exports instead of
  the `{ id, setup(), server() }` object form.
- Plugin APIs: `@opencode/plugin` (V2) and `@opencode-ai/plugin` (V1 types).
- On V2, permission evaluation runs **before** any prompt is published, so an
  allowed action never flashes a permission dialog first.
- V2 Auto engages after an explicit session selection. Use the picker to turn
  it on; a model configured only as an implicit global or agent default
  does not activate routing.
- Permission decisions are cached for 45 seconds per exact action+resources
  after an unresolved `ask` is classified.
- The model router is selectable in the normal `/models` UI.
- V1 only: the model inventory is read from the merged configuration, because
  the public 1.18 plugin API exposes no host model catalog.
- V1 only: ChatGPT/Codex routes are excluded, because OAuth connections cannot
  be verified on 1.18. The false negative is safe: excluding a real
  subscription loses one candidate, while routing on an API key would spend
  pay-as-you-go money.
- V1 only: OpenCode 1.18 visually restores the last real routed model after a
  turn; sticky routing keeps routing active in plugin state despite that
  visual limitation, with the router's own last selection as the dynamic
  sticky target.
- V1 only: selecting a different real model disables sticky routing. Re-selecting the exact same last-routed model cannot be distinguished from the TUI's automatic restoration by the public 1.18 plugin API.
- V1 only: provider-level retry decisions are left to OpenCode because the public 1.18 plugin API does not expose that internal hook.
- Connected `/connect` secrets are not read by the plugin; supply the System One credential through the environment variable named by `decision.apiKeyEnv` (default `OPENCODE_API_KEY`) or directly with `decision.apiKey`.
