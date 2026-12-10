/**
 * Provider health & failure classification: distinguishes quota exhaustion,
 * temporary rate limits, auth failures, network failures, invalid requests, and
 * user aborts, and applies model-, provider-, or shared-quota-pool cooldowns
 * respecting provider-supplied retry/reset timestamps.
 */

/** Default cooldown when no category-specific duration is configured (10m). */
export const FAILED_PROVIDER_COOLDOWN_MS = 10 * 60 * 1000

const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000
const MIN_RETRY_COOLDOWN_MS = 1_000

export type ErrorCategory =
  | "aborted"
  | "quota_exhausted"
  | "rate_limit"
  | "auth"
  | "network"
  | "invalid_request"

export type FailureScope = "none" | "model" | "provider" | "pool"

export interface ProviderErrorInput {
  readonly type: string
  readonly message: string
  readonly status?: number | undefined
  readonly response?: { readonly body: string } | undefined
  readonly retryAfterMs?: number | undefined
}

export interface ClassifiedError {
  readonly category: ErrorCategory
  readonly scope: FailureScope
  readonly retryable: boolean
  readonly retryAfterMs: number | undefined
  readonly reason: string
}

export interface CooldownConfig {
  readonly modelCooldownMs?: number
  readonly providerCooldownMs?: number
  readonly quotaCooldownMs?: number
  readonly authCooldownMs?: number
}

export interface CooldownCheck {
  readonly coolingDown: boolean
  readonly scope?: "model" | "provider" | "pool"
  readonly until?: number
  readonly reason?: string
}

/** Failure bookkeeping shared by the failover and candidate filter. */
export interface ProviderHealth {
  markFailed(providerID: string, durationMs?: number, reason?: string): void
  markModelFailed(modelRef: string, durationMs?: number, reason?: string): void
  markPoolFailed(poolID: string, durationMs?: number, reason?: string): void
  recordFailure(
    target: { readonly providerID: string; readonly id: string; readonly poolID?: string },
    classified: ClassifiedError,
  ): void
  isCoolingDown(providerID: string): boolean
  isModelCoolingDown(modelRef: string): boolean
  isPoolCoolingDown(poolID: string): boolean
  isTargetCoolingDown(target: { readonly providerID: string; readonly id: string; readonly poolID?: string }): CooldownCheck
  /** Providers currently cooling down, for traces and directives. */
  coolingDown(): string[]
  snapshot(): {
    readonly providers: Record<string, { until: number; reason: string }>
    readonly models: Record<string, { until: number; reason: string }>
    readonly pools: Record<string, { until: number; reason: string }>
  }
}

const QUOTA_EXHAUSTION_PATTERNS =
  /\b(insufficient_quota|quota\s*exceeded|usage\s*limit|exceeded\s+your\s+current\s+quota|credit\s*balance|insufficient\s*credits|billing|plan\s+limit|weekly\s+limit|5-?hour\s+limit|out\s+of\s+quota)\b/i
const AUTH_PATTERNS =
  /\b(unauthorized|invalid[\s_-]+api[\s_-]*key|authentication|needs_auth|expired[\s_-]+token|invalid[\s_-]+token|forbidden|permission[\s_-]+denied|account\s+suspended)\b/i
const RATE_LIMIT_PATTERNS =
  /\b(rate[\s_-]*limit|too\s+many\s+requests|overloaded|capacity|temporarily\s+unavailable|throttl)/i
const CONTEXT_OR_MODEL_PATTERNS =
  /\b(context[\s_-]*length[\s_-]*exceeded|maximum\s+context\s+length|prompt\s+is\s+too\s+long|too\s+many\s+tokens|model[\s_-]*not[\s_-]*found|unknown\s+model|unsupported\s+model|model\s+is\s+not\s+supported)\b/i
const INVALID_REQUEST_PATTERNS =
  /\b(invalid[\s_-]*request|bad\s+request|malformed|validation\s+error|schema\s+error)\b/i
const NETWORK_PATTERNS =
  /\b(econnreset|econnrefused|etimedout|enotfound|eai_again|socket\s+hang\s+up|network|fetch\s+failed|timed?\s*out|timeout|bad\s+gateway|service\s+unavailable|gateway\s+timeout)\b/i

/**
 * Classify a host `SessionError` into a failure category, cooldown scope,
 * retryability flag, and provider-requested retry delay if any.
 */
export function classifyProviderError(
  error: ProviderErrorInput,
  now: number = Date.now(),
): ClassifiedError {
  const type = error.type.trim().toLowerCase()
  const body = error.response?.body ?? ""
  const combined = `${error.message}\n${body}`.trim()
  const status = error.status

  if (type === "aborted" || type === "cancelled" || /\baborted\b/i.test(type)) {
    return { category: "aborted", scope: "none", retryable: false, retryAfterMs: undefined, reason: error.message || "aborted" }
  }

  const retryAfterMs = parseRetryDelayMs(error.retryAfterMs, combined, now)

  if (status === 402 || QUOTA_EXHAUSTION_PATTERNS.test(combined)) {
    return {
      category: "quota_exhausted",
      scope: "pool",
      retryable: true,
      retryAfterMs,
      reason: `quota exhausted: ${error.message || "limit reached"}`,
    }
  }

  if (status === 401 || status === 403 || AUTH_PATTERNS.test(combined)) {
    return {
      category: "auth",
      scope: "provider",
      retryable: true,
      retryAfterMs,
      reason: `authentication failed: ${error.message || `HTTP ${status ?? 401}`}`,
    }
  }

  if (status === 429 || status === 529 || RATE_LIMIT_PATTERNS.test(combined)) {
    const providerWide = status === 529 || /\b(account|organization|workspace|provider|overloaded)\b/i.test(combined)
    return {
      category: "rate_limit",
      scope: providerWide ? "provider" : "model",
      retryable: true,
      retryAfterMs,
      reason: `rate limited: ${error.message || `HTTP ${status ?? 429}`}`,
    }
  }

  if (
    status === 404 ||
    status === 413 ||
    CONTEXT_OR_MODEL_PATTERNS.test(combined)
  ) {
    return {
      category: "invalid_request",
      scope: "model",
      retryable: true,
      retryAfterMs: undefined,
      reason: `model/context incompatible: ${error.message || `HTTP ${status}`}`,
    }
  }

  if (status === 400 || status === 422 || INVALID_REQUEST_PATTERNS.test(combined)) {
    return {
      category: "invalid_request",
      scope: "model",
      retryable: false,
      retryAfterMs: undefined,
      reason: `invalid request: ${error.message || `HTTP ${status ?? 400}`}`,
    }
  }

  if (
    (status !== undefined && status >= 500) ||
    type === "network" ||
    type === "timeout" ||
    NETWORK_PATTERNS.test(combined)
  ) {
    return {
      category: "network",
      scope: "provider",
      retryable: true,
      retryAfterMs,
      reason: `provider/network failure: ${error.message || `HTTP ${status ?? type}`}`,
    }
  }

  return {
    category: "network",
    scope: "provider",
    retryable: true,
    retryAfterMs,
    reason: error.message || `provider error (${error.type})`,
  }
}

function parseRetryDelayMs(
  explicitMs: number | undefined,
  text: string,
  now: number,
): number | undefined {
  if (typeof explicitMs === "number" && Number.isFinite(explicitMs) && explicitMs > 0) {
    return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_RETRY_COOLDOWN_MS, Math.round(explicitMs)))
  }

  const isoMatch = /\b(?:resets?\s+at|retry\s+at|until)\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\b/i.exec(text)
  if (isoMatch?.[1]) {
    const parsed = Date.parse(isoMatch[1])
    if (Number.isFinite(parsed) && parsed > now) {
      return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_RETRY_COOLDOWN_MS, parsed - now))
    }
  }

  const relMatch = /\b(?:retry[- ]after|try\s+again\s+in|resets?\s+in)\s+(\d+)\s*(ms|s|sec|seconds?|m|min|minutes?|h|hr|hours?)\b/i.exec(text)
  if (relMatch?.[1] && relMatch[2]) {
    const amount = Number(relMatch[1])
    const unit = relMatch[2].toLowerCase()
    const factor = unit.startsWith("ms") ? 1 : unit.startsWith("s") ? 1_000 : unit.startsWith("m") ? 60_000 : 3_600_000
    if (Number.isFinite(amount) && amount > 0) {
      return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_RETRY_COOLDOWN_MS, amount * factor))
    }
  }

  return undefined
}

/**
 * Create the health tracker with model, provider, and shared-pool cooldowns.
 *
 * @param now Clock source, injected so cooldown expiry is testable.
 * @param defaultCooldownMs Fallback cooldown for `markFailed(providerID)`.
 * @param config Category-specific cooldown durations.
 */
export function createProviderHealth(
  now: () => number = Date.now,
  defaultCooldownMs = FAILED_PROVIDER_COOLDOWN_MS,
  config: CooldownConfig = {},
): ProviderHealth {
  const providers = new Map<string, { until: number; reason: string }>()
  const models = new Map<string, { until: number; reason: string }>()
  const pools = new Map<string, { until: number; reason: string }>()

  const modelCooldownMs = config.modelCooldownMs ?? defaultCooldownMs
  const providerCooldownMs = config.providerCooldownMs ?? defaultCooldownMs
  const quotaCooldownMs = config.quotaCooldownMs ?? Math.max(defaultCooldownMs, 30 * 60 * 1000)
  const authCooldownMs = config.authCooldownMs ?? Math.max(defaultCooldownMs, 30 * 60 * 1000)

  const readEntry = (
    map: Map<string, { until: number; reason: string }>,
    key: string,
  ): { until: number; reason: string } | undefined => {
    const entry = map.get(key)
    if (entry === undefined) return undefined
    if (entry.until > now()) return entry
    map.delete(key)
    return undefined
  }

  const writeEntry = (
    map: Map<string, { until: number; reason: string }>,
    key: string,
    durationMs: number,
    reason: string,
  ) => {
    const ms = Math.min(MAX_COOLDOWN_MS, Math.max(MIN_RETRY_COOLDOWN_MS, durationMs))
    const nextUntil = now() + ms
    const existing = readEntry(map, key)
    if (existing && existing.until >= nextUntil) return
    map.set(key, { until: nextUntil, reason })
  }

  const activeEntries = (map: Map<string, { until: number; reason: string }>) => {
    const out: Record<string, { until: number; reason: string }> = {}
    for (const key of [...map.keys()]) {
      const entry = readEntry(map, key)
      if (entry) out[key] = entry
    }
    return out
  }

  return {
    markFailed(providerID, durationMs = providerCooldownMs, reason = "provider failure") {
      writeEntry(providers, providerID, durationMs, reason)
    },
    markModelFailed(modelRef, durationMs = modelCooldownMs, reason = "model failure") {
      writeEntry(models, modelRef, durationMs, reason)
    },
    markPoolFailed(poolID, durationMs = quotaCooldownMs, reason = "quota pool cooldown") {
      writeEntry(pools, poolID, durationMs, reason)
    },
    recordFailure(target, classified) {
      if (classified.scope === "none") return
      const ref = `${target.providerID}/${target.id}`
      const defaultForCategory =
        classified.category === "quota_exhausted"
          ? quotaCooldownMs
          : classified.category === "auth"
            ? authCooldownMs
            : classified.scope === "model"
              ? modelCooldownMs
              : providerCooldownMs
      const durationMs = classified.retryAfterMs ?? defaultForCategory
      if (classified.scope === "pool") {
        if (target.poolID) {
          writeEntry(pools, target.poolID, durationMs, classified.reason)
        } else {
          writeEntry(providers, target.providerID, durationMs, classified.reason)
        }
        return
      }
      if (classified.scope === "provider") {
        writeEntry(providers, target.providerID, durationMs, classified.reason)
        return
      }
      writeEntry(models, ref, durationMs, classified.reason)
    },
    isCoolingDown(providerID) {
      return readEntry(providers, providerID) !== undefined
    },
    isModelCoolingDown(modelRef) {
      return readEntry(models, modelRef) !== undefined
    },
    isPoolCoolingDown(poolID) {
      return readEntry(pools, poolID) !== undefined
    },
    isTargetCoolingDown(target) {
      if (target.poolID) {
        const poolEntry = readEntry(pools, target.poolID)
        if (poolEntry) return { coolingDown: true, scope: "pool", until: poolEntry.until, reason: poolEntry.reason }
      }
      const providerEntry = readEntry(providers, target.providerID)
      if (providerEntry) {
        return { coolingDown: true, scope: "provider", until: providerEntry.until, reason: providerEntry.reason }
      }
      const modelEntry = readEntry(models, `${target.providerID}/${target.id}`)
      if (modelEntry) {
        return { coolingDown: true, scope: "model", until: modelEntry.until, reason: modelEntry.reason }
      }
      return { coolingDown: false }
    },
    coolingDown() {
      return [...providers.keys()].filter((providerID) => readEntry(providers, providerID) !== undefined)
    },
    snapshot() {
      return {
        providers: activeEntries(providers),
        models: activeEntries(models),
        pools: activeEntries(pools),
      }
    },
  }
}
