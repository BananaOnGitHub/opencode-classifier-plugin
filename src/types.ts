/**
 * Legacy complexity band.
 *
 * Retained only so the V1 adapter keeps compiling while it transitions to the
 * routing contracts; nothing in the plugin core uses it anymore. Task
 * complexity is a signal (`RouteClassification.complexity`), not a model
 * selector. Delete once `src/v1.ts` stops depending on it.
 */
export type ModelTier = "fast" | "normal" | "deep"

export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

export interface DecisionOptions {
  /** V2 only: allow external classification for separately enabled legacy features. */
  enabled?: boolean
  endpoint?: string
  model?: string
  apiKey?: string
  apiKeyEnv?: string
  requireAuth?: boolean
  timeoutMs?: number
  retries?: number
}

export interface ModelProfileOverride {
  tier?: "economy" | "balanced" | "advanced"
  coding?: number
  reasoning?: number
  research?: number
  toolUse?: number
  speed?: number
  effortCost?: Record<string, number>
  costPerMTok?: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
  }
}

export interface StickinessOptions {
  /** Keep the incumbent model unless a challenger exceeds the switching friction. */
  enabled?: boolean
  /** Base score advantage a challenger needs to justify switching away from the incumbent. */
  switchThreshold?: number
  /** Additional friction scaled by active context size for prompt-cache loss & reprocessing. */
  cacheFriction?: number
  /** Additional friction when switching into or out of Antigravity ACP mid-session. */
  acpSwitchPenalty?: number
  /** Context token count at which cacheFriction reaches full weight. */
  contextReferenceTokens?: number
}

export interface ScoringWeightsOptions {
  qualitySurplus?: number
  capabilityFit?: number
  quotaPressure?: number
  expiringQuota?: number
  burnCost?: number
  speedFit?: number
}

export interface FreeFallbackOptions {
  /** Allow fallback to genuinely free models when all subscriptions are unavailable/exhausted. */
  enabled?: boolean
  /** Optional provider allowlist for free fallback (defaults to OpenCode native & OpenRouter :free). */
  providers?: string[]
  /** Optional explicit free model refs (e.g. `provider/model`). */
  models?: string[]
}

export interface OpenRouterFallbackOptions {
  /** Strictly opt-in paid fallback through OpenRouter when subscriptions and free fallbacks are unavailable. */
  enabled?: boolean
  /** Explicit OpenRouter model IDs (e.g. `openrouter/auto` or `anthropic/claude-sonnet-4`). */
  models?: string[]
  /** Allow OpenRouter's native automatic router (`openrouter/auto`) when available. */
  allowAutoRouter?: boolean
}

export interface FallbackOptions {
  free?: FreeFallbackOptions
  openrouter?: OpenRouterFallbackOptions
}

export interface FailoverOptions {
  /** Enable bounded retry failover on V2 Auto sessions. */
  enabled?: boolean
  /** Maximum failover model switches per turn. */
  maxRetries?: number
  /** Cooldown seconds for model-scoped rate-limit/unavailable errors. */
  modelCooldownSeconds?: number
  /** Cooldown seconds for provider-scoped network/transient errors. */
  providerCooldownSeconds?: number
  /** Cooldown seconds when a shared quota pool reports exhaustion without a reset timestamp. */
  quotaCooldownSeconds?: number
  /** Cooldown seconds when a provider fails authentication. */
  authCooldownSeconds?: number
}

export interface SpendingOptions {
  /** Strictly opt-in spending controls for metered fallback (disabled by default). */
  enabled?: boolean
  /** User-configured maximum local cumulative budget in USD. */
  maxSpendUsd?: number
  /** Maximum estimated cost per single request in USD. */
  maxRequestUsd?: number
  /** Conservative USD reservation when a paid model (such as openrouter/auto) has incomplete pricing. */
  conservativeUnpricedUsd?: number
  /** Require a fresh OpenRouter allowance row in quota-export.json before allowing paid spend. */
  requireExportAllowance?: boolean
  /** Maximum age of external OpenRouter export data before failing closed. */
  staleAfterSeconds?: number
}

/**
 * V2 Auto routing uses live catalog discovery and/or an ordered candidate list.
 * V1 retains the legacy subscription discovery and quota settings.
 */
export interface ModelRoutingOptions {
  /** Switch for subscription model routing. */
  enabled?: boolean
  /** V2 only: discover all eligible live catalog models on supported subscription providers. */
  discover?: boolean
  /** Task classification mode: local deterministic by default; external requires decision.enabled. */
  classifier?: "local" | "external"
  /** V2 only: allowlist of native `provider/model` or `provider/model#variant` (or `provider/*`) refs. */
  candidates?: string[]
  /** Configurable model capability profile overrides keyed by ref, model ID, or glob. */
  profiles?: Record<string, ModelProfileOverride>
  /** Session stickiness & cache-aware switching hysteresis. */
  stickiness?: StickinessOptions
  /** Optional scoring weight overrides. */
  scoring?: ScoringWeightsOptions
  /** Optional free & metered fallback configuration (disabled by default). */
  fallback?: FallbackOptions
  /** Bounded retry failover and cooldown configuration. */
  failover?: FailoverOptions
  /** Conservative spending limits for paid fallback (disabled by default). */
  spending?: SpendingOptions
  /** Share of a quota window the router refuses to spend. */
  safetyMargin?: number
  /**
   * Never route to these. A pattern without `/` matches a provider ID
   * (`corp-proxy`), one with `/` matches `provider/model`; `*` is a wildcard.
   */
  exclude?: string[]
  /**
   * V1 provider ID → ai-usagebar vendor ID; on V2 it is also a fallback
   * export-provider mapping (for example `{ "my-proxy": "copilot" }`).
   */
  providerPools?: Record<string, string>
  /**
   * Provider ID → another provider ID it stands for, for custom providers
   * (for example `{ "my-glm": "zai-coding-plan" }`). The alias is read as the
   * target when matching subscriptions and when looking up model profiles.
   */
  providerAliases?: Record<string, string>
  /** models.dev cache used to derive profiles; defaults to OpenCode's cache. */
  referenceCatalog?: string
  quota?: {
    enabled?: boolean
    /** OpenCode Quota schema-v3 export file. Default: XDG cache quota-export.json. */
    exportPath?: string
    /** Maximum age of both the provider row and exported snapshot. */
    maxAgeSeconds?: number
    /** Provider ID -> canonical export provider ID (e.g. antigravity-acp -> google-agy). */
    providers?: Record<string, string>
    /** Provider ID / canonical export provider ID -> reserved fraction from 0 to 0.9. */
    reserves?: Record<string, number>
    /** V1-only ai-usagebar compatibility settings. */
    binary?: string
    args?: string[]
    vendorArgs?: string[]
    timeoutMs?: number
    refreshSeconds?: number
  }
  /**
   * Signal cutoffs, kept identical to the retired fixed-model router so
   * existing tuning carries over unchanged.
   */
  thresholds?: {
    fastChoice?: number
    deepChoice?: number
    deepReasoning?: number
    highRisk?: number
  }
}

export interface AutoModeOptions {
  enabled?: boolean
  onError?: "ask" | "preserve"
  commandRules?: {
    ask?: string[]
    deny?: string[]
  }
  thresholds?: {
    autoAllow?: number
    projectChange?: number
    reversibleAllow?: number
    riskAsk?: number
    deny?: number
  }
  allowReversibleProjectChanges?: boolean
  denyHighRisk?: boolean
}

export interface DomainRoutingOptions {
  enabled?: boolean
  minimumProbability?: number
  byDomain?: Record<string, string>
}

/**
 * Routing group: which model takes the task and which agent runs it. The
 * group switch turns both off; each feature also has its own switch.
 */
export interface RoutingOptions {
  enabled?: boolean
  models?: ModelRoutingOptions
  agents?: DomainRoutingOptions
}

/** Large tool output trimmed to what the task needs, per request. */
export interface ToolOutputOptions {
  enabled?: boolean
  minChars?: number
  chunkChars?: number
  minimumCandidates?: number
  maxCandidates?: number
  maxBatches?: number
  relevantAt?: number
}

/**
 * Skill and Code Mode namespace selection: Jev decides which skills and MCP
 * or plugin tool namespaces the task needs, and only those are described to
 * the model. The rest stay reachable by skill ID or Code Mode `search`.
 */
export interface CapabilityOptions {
  enabled?: boolean
  /** Minimum Jev relevance for a skill or namespace to be described in full. */
  relevantAt?: number
  /** Skills and Code Mode namespaces that are always described in full. */
  alwaysInclude?: {
    skills?: string[]
    namespaces?: string[]
  }
}

/**
 * Context group: what each model request carries. The group switch turns
 * both off; each feature also has its own switch.
 */
export interface ContextOptions {
  enabled?: boolean
  toolOutput?: ToolOutputOptions
  capabilities?: CapabilityOptions
}

export interface PrivacyOptions {
  maxStateChars?: number
  maxPromptChars?: number
  maxEvidenceChars?: number
  maxResourceChars?: number
  includePermissionMetadata?: boolean
}

export interface PluginOptions {
  debug?: boolean
  /**
   * Trace log file. When unset, `OPENCODE_CLASSIFIER_LOG` is used, then
   * `$XDG_STATE_HOME/opencode/opencode-classifier-plugin.log` while `debug` is
   * on; otherwise nothing is written.
   */
  logFile?: string
  decision?: DecisionOptions
  routing?: RoutingOptions
  autoMode?: AutoModeOptions
  context?: ContextOptions
  privacy?: PrivacyOptions
}

export interface ResolvedOptions {
  debug: boolean
  logFile: string
  decision: Required<DecisionOptions>
  /** Each `enabled` already includes its group switch. */
  routing: {
    models: {
      enabled: boolean
      discover: boolean
      classifier: "local" | "external"
      candidates: string[]
      profiles: Record<string, ModelProfileOverride>
      stickiness: Required<StickinessOptions>
      scoring: Required<ScoringWeightsOptions>
      fallback: {
        free: Required<FreeFallbackOptions>
        openrouter: Required<OpenRouterFallbackOptions>
      }
      failover: Required<FailoverOptions>
      spending: Required<SpendingOptions>
      safetyMargin: number
      exclude: string[]
      providerPools: Record<string, string>
      providerAliases: Record<string, string>
      referenceCatalog: string
      quota: Required<Pick<NonNullable<ModelRoutingOptions["quota"]>, "enabled" | "exportPath" | "maxAgeSeconds" | "providers" | "reserves" | "binary" | "args" | "vendorArgs" | "timeoutMs" | "refreshSeconds">>
      thresholds: Required<NonNullable<ModelRoutingOptions["thresholds"]>>
    }
    agents: {
      enabled: boolean
      minimumProbability: number
      byDomain: Record<string, string>
    }
  }
  autoMode: {
    enabled: boolean
    onError: "ask" | "preserve"
    commandRules: {
      ask: string[]
      deny: string[]
    }
    thresholds: Required<NonNullable<AutoModeOptions["thresholds"]>>
    allowReversibleProjectChanges: boolean
    denyHighRisk: boolean
  }
  /** Each `enabled` already includes its group switch. */
  context: {
    toolOutput: Required<ToolOutputOptions>
    capabilities: {
      enabled: boolean
      relevantAt: number
      alwaysInclude: {
        skills: string[]
        namespaces: string[]
      }
    }
  }
  privacy: Required<PrivacyOptions>
}

export type JevQuestion =
  | { type: "noul"; instructions: string }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] | Record<string, string> }

export type JevAnswer =
  | { type: "noul"; noul: number }
  | {
      type: "choice"
      choice: string
      confidence?: number
      probabilities?: Record<string, number>
    }
  | {
      type: "score"
      score: number
      confidence?: number
      probabilities?: Record<string, number>
      legend?: Record<string, string>
    }

export interface JevResponse {
  model?: string
  answers: Record<string, JevAnswer>
  usage?: {
    input_tokens?: number
    output_tokens?: number
  }
}

export interface RouteClassification {
  /**
   * Task-complexity signal only. It no longer names a model: the router reads
   * it together with `deepReasoning`, `highRisk` and `research` to pick a
   * capability tier and a reasoning-effort ceiling.
   */
  complexity: "fast" | "normal" | "deep"
  complexityProbability: number
  deepReasoning: number
  highRisk: number
  domain?: string
  domainProbability?: number
  research: number
}

export interface PermissionSignals {
  readOnly: number
  modifiesProjectFiles: number
  outsideWorkspace: number
  destructive: number
  reversible: number
  changesVcsHistory: number
  executesDownloadedCode: number
  externalSideEffect: number
  sensitiveData: number
  privilegeEscalation: number
}

export interface SessionRuntimeState {
  task?: string
  /** Whether the V1 adapter is currently steering the model. */
  routerActive: boolean
  lastRoutedModel?: ModelRef
  turnModel?: ModelRef
  directives: string[]
}
