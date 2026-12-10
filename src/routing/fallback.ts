import { VIRTUAL_PROVIDER_ID, formatModelRef } from "../config.ts"
import type { ModelRef, ResolvedOptions } from "../types.ts"
import type { ExclusionMatcher } from "./exclude.ts"

export type FallbackTier = "free" | "openrouter"

export interface FallbackCandidate {
  readonly ref: ModelRef
  readonly tier: FallbackTier
  readonly freeReason?: string
  readonly isOpenRouterAuto?: boolean
}

type FallbackOptions = ResolvedOptions["routing"]["models"]["fallback"]

const DEFAULT_FREE_PROVIDERS = new Set(["opencode", "opencode-zen"])

/**
 * Determine whether a live catalog entry is genuinely free rather than missing
 * pricing metadata or carrying a zero-valued subscription placeholder.
 */
export function classifyFreeModel(
  entry: unknown,
  options: FallbackOptions["free"],
  now: number = Date.now(),
): { readonly free: boolean; readonly reason?: string } {
  const record = asRecord(entry)
  if (!record) return { free: false }
  const providerID = readString(record.providerID)
  const id = readString(record.id)
  if (!providerID || !id || providerID === VIRTUAL_PROVIDER_ID) return { free: false }
  if (record.enabled === false || record.status === "deprecated") return { free: false }
  const type = readString(record.type)
  if (type && type !== "chat") return { free: false }

  const ref = `${providerID}/${id}`
  const explicitModels = new Set(options.models.map((item) => item.trim()))
  const explicitMatch = explicitModels.has(ref)

  const cost = Array.isArray(record.cost) ? asRecord(record.cost[0]) : undefined
  const hasPublishedPrice = cost !== undefined && (positive(cost.input) || positive(cost.output))
  const hasExplicitZeroCost =
    cost !== undefined &&
    typeof cost.input === "number" &&
    typeof cost.output === "number" &&
    cost.input === 0 &&
    cost.output === 0

  // 1. Active host promotion with factor === 0 (explicitly free promotional window).
  const promo = asRecord(asRecord(record.experimental)?.promotion)
  if (promo && promo.factor === 0 && isPromotionActive(promo.until, now)) {
    return { free: true, reason: "active zero-cost promotion" }
  }

  // Paid published prices are never free without an active zero-cost promotion.
  if (hasPublishedPrice) return { free: false }

  // 2. Explicit user allowlist in fallback.free.models (still guarded against positive prices above).
  if (explicitMatch) {
    return { free: true, reason: "explicitly configured free fallback model" }
  }

  // 3. OpenRouter `:free` endpoint (either empty cost or explicit 0/0 cost).
  const wireID = readString(record.modelID) ?? id
  if (providerID === "openrouter" && (id.endsWith(":free") || wireID.endsWith(":free"))) {
    return { free: true, reason: "OpenRouter :free tier" }
  }

  // 4. Native OpenCode free provider or explicitly allowlisted free provider:
  // requires explicit 0/0 cost tier (not empty `cost: []`) or `-free` suffix.
  const allowedProviders = options.providers.length > 0
    ? new Set(options.providers)
    : DEFAULT_FREE_PROVIDERS
  if (allowedProviders.has(providerID)) {
    if (hasExplicitZeroCost) {
      return { free: true, reason: `${providerID} explicit zero-cost tier` }
    }
    if (id.endsWith("-free") || wireID.endsWith("-free")) {
      return { free: true, reason: `${providerID} -free model` }
    }
  }

  return { free: false }
}

/**
 * Discover eligible fallback candidates from the live catalog in strict tier order:
 * free models first (if enabled), then paid OpenRouter models (if enabled).
 */
export function discoverFallbackCandidates(
  catalogEntries: readonly unknown[],
  options: FallbackOptions,
  isExcluded: ExclusionMatcher,
  now: number = Date.now(),
): {
  readonly free: FallbackCandidate[]
  readonly openrouter: FallbackCandidate[]
} {
  const free: FallbackCandidate[] = []
  const openrouter: FallbackCandidate[] = []
  const seenFree = new Set<string>()
  const seenOpenRouter = new Set<string>()

  if (options.free.enabled) {
    for (const entry of catalogEntries) {
      const record = asRecord(entry)
      const providerID = readString(record?.providerID)
      const id = readString(record?.id)
      if (!providerID || !id || isExcluded(providerID, id)) continue
      const verdict = classifyFreeModel(entry, options.free, now)
      if (!verdict.free) continue
      const ref: ModelRef = { providerID, id }
      const formatted = formatModelRef(ref)
      if (seenFree.has(formatted)) continue
      seenFree.add(formatted)
      free.push({
        ref,
        tier: "free",
        ...(verdict.reason ? { freeReason: verdict.reason } : {}),
      })
    }
  }

  if (options.openrouter.enabled) {
    const configured = options.openrouter.models.map((item) => item.trim()).filter(Boolean)
    for (const entry of catalogEntries) {
      const record = asRecord(entry)
      if (!record || record.enabled === false || record.status === "deprecated") continue
      const providerID = readString(record.providerID)
      const id = readString(record.id)
      const type = readString(record.type)
      if (providerID !== "openrouter" || !id || (type && type !== "chat")) continue
      if (isExcluded(providerID, id)) continue

      // `:free` endpoints belong to the free tier, not the metered OpenRouter tier.
      const wireID = readString(record.modelID) ?? id
      if (id.endsWith(":free") || wireID.endsWith(":free")) continue

      const isAuto = id === "auto" || id === "openrouter/auto"
      if (isAuto && !options.openrouter.allowAutoRouter) continue

      if (configured.length > 0 && !matchesOpenRouterConfig(id, configured)) continue

      const ref: ModelRef = { providerID, id }
      const formatted = formatModelRef(ref)
      if (seenOpenRouter.has(formatted)) continue
      seenOpenRouter.add(formatted)
      openrouter.push({
        ref,
        tier: "openrouter",
        ...(isAuto ? { isOpenRouterAuto: true } : {}),
      })
    }
  }

  return { free, openrouter }
}

function matchesOpenRouterConfig(id: string, configured: readonly string[]): boolean {
  const full = `openrouter/${id}`
  return configured.some((pattern) => {
    const clean = pattern.split("#")[0]?.trim() ?? ""
    return clean === id || clean === full || (id.startsWith("openrouter/") && clean === id.slice("openrouter/".length))
  })
}

function isPromotionActive(until: unknown, now: number): boolean {
  if (until === undefined) return true
  if (typeof until !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(until.trim())) return false
  const todayUtc = new Date(now).toISOString().slice(0, 10)
  return until.trim() >= todayUtc
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}

function positive(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0
}
