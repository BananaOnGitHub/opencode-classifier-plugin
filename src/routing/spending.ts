import type { ResolvedOptions } from "../types.ts"
import type { CatalogModel, ModelProfile, RoutableModel, TaskRequirements } from "./contracts.ts"
import { estimateCostUsd } from "./estimate.ts"

/**
 * Conservative local spending controls for metered fallback (OpenRouter).
 *
 * IMPORTANT: Local accounting and cached `quota-export.json` snapshots are
 * best-effort safeguards based on estimated token usage and periodic exports.
 * Provider-enforced hard caps (such as an OpenRouter API key credit limit)
 * remain the authoritative ceiling against multi-client or concurrent overages.
 */

export const SPENDING_STORAGE_KEY = "routing.spending.v1"
const RESERVATION_TTL_MS = 10 * 60 * 1000
const MAX_LEDGER_ENTRIES = 500

export type SpendingOptions = ResolvedOptions["routing"]["models"]["spending"]

export interface ExternalAllowanceSnapshot {
  readonly status: "ok" | "stale" | "unavailable" | "error" | "unknown"
  readonly remainingAllowanceUsd: number | null
  readonly reportedSpendUsd: number | null
  readonly limitUsd: number | null
  readonly unlimited: boolean
  readonly fetchedAt: number | null
  readonly reason: string
}

export interface SpendingCheckResult {
  readonly allowed: boolean
  readonly reason: string
  readonly configuredBudgetUsd: number
  readonly localSpentUsd: number
  readonly activeReservedUsd: number
  readonly estimatedRequestUsd: number
  readonly pricingComplete: boolean
  readonly external: ExternalAllowanceSnapshot
  readonly effectiveRemainingUsd: number | null
  readonly reservationID?: string
}

export interface SpendingStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

interface SpendEntry {
  readonly amountUsd: number
  readonly recordedAt: number
  readonly sessionID: string
  readonly ref: string
  readonly actual: boolean
}

interface SpendReservation {
  readonly id: string
  readonly sessionID: string
  readonly ref: string
  readonly amountUsd: number
  readonly createdAt: number
  readonly expiresAt: number
}

interface PersistedSpendingState {
  readonly localSpentUsd: number
  readonly entries: readonly SpendEntry[]
  readonly reservations: readonly SpendReservation[]
}

export interface SpendingController {
  checkAndReserve(input: {
    readonly sessionID: string
    readonly ref: string
    readonly estimatedRequestUsd: number
    readonly pricingComplete: boolean
    readonly rawExport: unknown
  }): Promise<SpendingCheckResult>
  settle(reservationID: string, actualUsd?: number): Promise<void>
  release(reservationID: string): Promise<void>
  releaseSession(sessionID: string): Promise<void>
  inspect(): Promise<PersistedSpendingState>
}

/**
 * Compute a conservative USD cost estimate for a metered fallback model.
 * When catalog pricing is absent or incomplete (for example `openrouter/auto`
 * or an unpriced paid model), falls back to `options.conservativeUnpricedUsd`
 * and marks `pricingComplete: false`.
 */
export function estimateFallbackRequestCostUsd(
  catalog: CatalogModel,
  profile: ModelProfile,
  requirements: TaskRequirements,
  options: SpendingOptions,
  isOpenRouterAuto = false,
): { readonly estimatedUsd: number; readonly pricingComplete: boolean } {
  const hasPublishedPrice = !isOpenRouterAuto && (catalog.costPerMTok.input > 0 || catalog.costPerMTok.output > 0)
  if (!hasPublishedPrice) {
    return {
      estimatedUsd: options.conservativeUnpricedUsd,
      pricingComplete: false,
    }
  }

  const fakeModel: RoutableModel = {
    key: `${catalog.providerID}/${catalog.modelID}`,
    ref: `${catalog.providerID}/${catalog.modelID}`,
    catalog,
    route: {
      id: catalog.providerID,
      label: catalog.providerID,
      poolID: catalog.providerID,
      providerIDs: [catalog.providerID],
      usageEntryIDs: [],
      connection: { requireOAuth: false },
    },
    profile,
  }

  const estimated = estimateCostUsd(fakeModel, {
    inputTokens: requirements.estimatedInputTokens,
    outputTokens: requirements.estimatedOutputTokens,
    turns: Math.max(1, requirements.estimatedTurns),
    cacheHitRatio: 0,
    effortMultiplier: 1,
  })
  return {
    estimatedUsd: Math.max(0.0001, estimated),
    pricingComplete: true,
  }
}

/**
 * Parse OpenRouter key allowance and actual spend from OpenCode Quota's
 * schema-v3 export (`providers.openrouter`). Fails conservatively on invalid,
 * stale, partial, or errored data.
 */
export function parseOpenRouterAllowance(
  rawExport: unknown,
  staleAfterSeconds: number,
  now: number = Date.now(),
): ExternalAllowanceSnapshot {
  const root = asRecord(rawExport)
  if (
    !root ||
    root.version !== 3 ||
    finite(root.exportedAt) === undefined ||
    finite(root.cacheAgeSeconds) === undefined ||
    !asRecord(root.providers)
  ) {
    return {
      status: "unavailable",
      remainingAllowanceUsd: null,
      reportedSpendUsd: null,
      limitUsd: null,
      unlimited: false,
      fetchedAt: null,
      reason: "quota export missing or invalid (expected schema v3)",
    }
  }

  const provider = asRecord((root.providers as Record<string, unknown>).openrouter)
  if (!provider) {
    return {
      status: "unavailable",
      remainingAllowanceUsd: null,
      reportedSpendUsd: null,
      limitUsd: null,
      unlimited: false,
      fetchedAt: null,
      reason: "providers.openrouter is absent in quota-export.json",
    }
  }

  const status = provider.status
  if (status === "unavailable") {
    return {
      status: "unavailable",
      remainingAllowanceUsd: null,
      reportedSpendUsd: null,
      limitUsd: null,
      unlimited: false,
      fetchedAt: null,
      reason: "openrouter quota provider is unavailable",
    }
  }

  const fetchedAtSeconds = finite(provider.fetchedAt)
  const fetchedAt = fetchedAtSeconds === undefined ? null : fetchedAtSeconds * 1000
  if (status === "error" || status === "partial") {
    return {
      status: "error",
      remainingAllowanceUsd: null,
      reportedSpendUsd: null,
      limitUsd: null,
      unlimited: false,
      fetchedAt,
      reason: `openrouter quota provider status is ${status}`,
    }
  }
  if (status !== "ok" || fetchedAt === null) {
    return {
      status: "unknown",
      remainingAllowanceUsd: null,
      reportedSpendUsd: null,
      limitUsd: null,
      unlimited: false,
      fetchedAt,
      reason: "openrouter quota provider lacks a valid ok status or fetchedAt timestamp",
    }
  }

  const ageSeconds = Math.max(0, (now - fetchedAt) / 1000)
  if (ageSeconds > staleAfterSeconds) {
    return {
      status: "stale",
      remainingAllowanceUsd: null,
      reportedSpendUsd: null,
      limitUsd: null,
      unlimited: false,
      fetchedAt,
      reason: `openrouter allowance snapshot is stale (${Math.floor(ageSeconds)}s old, limit ${staleAfterSeconds}s)`,
    }
  }

  const entries = Array.isArray(provider.entries) ? provider.entries.map(asRecord).filter((e): e is Record<string, unknown> => e !== undefined) : []
  if (entries.length === 0) {
    return {
      status: "unknown",
      remainingAllowanceUsd: null,
      reportedSpendUsd: null,
      limitUsd: null,
      unlimited: false,
      fetchedAt,
      reason: "openrouter quota provider reports no entries",
    }
  }

  let minRemaining: number | null = null
  let maxSpent: number | null = null
  let minLimit: number | null = null
  let explicitUnlimited = false

  for (const entry of entries) {
    const parsed = parseAllowanceEntry(entry)
    if (parsed.unlimited) explicitUnlimited = true
    if (parsed.remainingUsd !== null) {
      minRemaining = minRemaining === null ? parsed.remainingUsd : Math.min(minRemaining, parsed.remainingUsd)
    }
    if (parsed.spentUsd !== null) {
      maxSpent = maxSpent === null ? parsed.spentUsd : Math.max(maxSpent, parsed.spentUsd)
    }
    if (parsed.limitUsd !== null) {
      minLimit = minLimit === null ? parsed.limitUsd : Math.min(minLimit, parsed.limitUsd)
    }
  }

  if (minRemaining === null && !explicitUnlimited) {
    return {
      status: "unknown",
      remainingAllowanceUsd: null,
      reportedSpendUsd: maxSpent,
      limitUsd: minLimit,
      unlimited: false,
      fetchedAt,
      reason: "openrouter export entries contain no verifiable remaining allowance",
    }
  }

  return {
    status: "ok",
    remainingAllowanceUsd: minRemaining,
    reportedSpendUsd: maxSpent,
    limitUsd: minLimit,
    unlimited: explicitUnlimited && minRemaining === null,
    fetchedAt,
    reason: minRemaining !== null
      ? `openrouter key allowance $${minRemaining.toFixed(4)} remaining`
      : "openrouter key reports explicitly unlimited balance",
  }
}

function parseAllowanceEntry(entry: Record<string, unknown>): {
  remainingUsd: number | null
  spentUsd: number | null
  limitUsd: number | null
  unlimited: boolean
} {
  const numRemaining = finite(entry.remainingUsd) ?? finite(entry.limitRemaining)
  const numLimit = finite(entry.limitUsd) ?? finite(entry.limit)
  const numUsed = finite(entry.usedUsd) ?? finite(entry.usage)
  if (numRemaining !== undefined || (numLimit !== undefined && numUsed !== undefined)) {
    const limitUsd = numLimit ?? null
    const spentUsd = numUsed ?? null
    const remainingUsd = numRemaining ?? Math.max(0, numLimit! - numUsed!)
    return { remainingUsd, spentUsd, limitUsd, unlimited: false }
  }

  if (entry.renderType === "percent" && finite(entry.percentRemaining) !== undefined && numLimit !== undefined) {
    const remainingUsd = Math.max(0, (numLimit * Math.min(100, finite(entry.percentRemaining)!)) / 100)
    const spentUsd = Math.max(0, numLimit - remainingUsd)
    return { remainingUsd, spentUsd, limitUsd: numLimit, unlimited: false }
  }

  const rawValue = typeof entry.value === "string" ? entry.value.trim() : ""
  if (!rawValue) return { remainingUsd: null, spentUsd: null, limitUsd: null, unlimited: false }
  if (/^unlimited(?:\b|\s)/i.test(rawValue)) {
    return { remainingUsd: null, spentUsd: null, limitUsd: null, unlimited: true }
  }

  // Match "$3.20 / $10.00" (spent / limit)
  const pairMatch = /\$\s*([\d,]+(?:\.\d+)?)\s*\/\s*\$\s*([\d,]+(?:\.\d+)?)/.exec(rawValue)
  if (pairMatch?.[1] && pairMatch[2]) {
    const spentUsd = Number(pairMatch[1].replaceAll(",", ""))
    const limitUsd = Number(pairMatch[2].replaceAll(",", ""))
    if (Number.isFinite(spentUsd) && Number.isFinite(limitUsd)) {
      return { remainingUsd: Math.max(0, limitUsd - spentUsd), spentUsd, limitUsd, unlimited: false }
    }
  }

  // Match "$12.34" or "$12.34 left/remaining"
  const singleMatch = /\$\s*([\d,]+(?:\.\d+)?)/.exec(rawValue)
  if (singleMatch?.[1]) {
    const amount = Number(singleMatch[1].replaceAll(",", ""))
    if (Number.isFinite(amount)) {
      if (/\b(used|spent)\b/i.test(rawValue)) {
        return { remainingUsd: null, spentUsd: amount, limitUsd: numLimit ?? null, unlimited: false }
      }
      return { remainingUsd: amount, spentUsd: null, limitUsd: numLimit ?? null, unlimited: false }
    }
  }

  return { remainingUsd: null, spentUsd: null, limitUsd: null, unlimited: false }
}

/**
 * Create a conservative, storage-backed spending controller that serializes
 * concurrent reservations and combines local budget tracking with OpenRouter's
 * external allowance snapshot.
 */
export function createSpendingController(
  storage: SpendingStorage,
  options: SpendingOptions,
  now: () => number = Date.now,
): SpendingController {
  let lock = Promise.resolve()
  let counter = 0

  const withLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const run = lock.then(fn)
    lock = run.then(() => undefined, () => undefined)
    return run
  }

  const readState = async (): Promise<PersistedSpendingState> => {
    const raw = await storage.get(SPENDING_STORAGE_KEY).catch(() => undefined)
    const record = asRecord(raw)
    const currentNow = now()
    const localSpentUsd = finite(record?.localSpentUsd) ?? 0
    const entries = Array.isArray(record?.entries)
      ? record.entries.filter((item): item is SpendEntry => {
          const r = asRecord(item)
          return Boolean(
            r &&
              finite(r.amountUsd) !== undefined &&
              finite(r.recordedAt) !== undefined &&
              typeof r.sessionID === "string" &&
              typeof r.ref === "string",
          )
        })
      : []
    const reservations = Array.isArray(record?.reservations)
      ? record.reservations.filter((item): item is SpendReservation => {
          const r = asRecord(item)
          return Boolean(
            r &&
              typeof r.id === "string" &&
              typeof r.sessionID === "string" &&
              typeof r.ref === "string" &&
              finite(r.amountUsd) !== undefined &&
              (finite(r.expiresAt) ?? 0) > currentNow,
          )
        })
      : []
    return {
      localSpentUsd: Math.max(0, localSpentUsd),
      entries,
      reservations,
    }
  }

  const writeState = async (state: PersistedSpendingState): Promise<void> => {
    const trimmedEntries = state.entries.slice(-MAX_LEDGER_ENTRIES)
    await storage.set(SPENDING_STORAGE_KEY, {
      localSpentUsd: state.localSpentUsd,
      entries: trimmedEntries,
      reservations: state.reservations,
    })
  }

  return {
    checkAndReserve: (input) =>
      withLock(async () => {
        const currentNow = now()
        const state = await readState()
        const activeReservedUsd = state.reservations.reduce((sum, item) => sum + item.amountUsd, 0)
        const external = parseOpenRouterAllowance(input.rawExport, options.staleAfterSeconds, currentNow)

        const deny = (reason: string, effectiveRemainingUsd: number | null = null): SpendingCheckResult => ({
          allowed: false,
          reason,
          configuredBudgetUsd: options.maxSpendUsd,
          localSpentUsd: state.localSpentUsd,
          activeReservedUsd,
          estimatedRequestUsd: input.estimatedRequestUsd,
          pricingComplete: input.pricingComplete,
          external,
          effectiveRemainingUsd,
        })

        if (!options.enabled) {
          return deny("external spending controls are disabled")
        }
        if (!(options.maxSpendUsd > 0)) {
          return deny("configured spending budget maxSpendUsd must be greater than zero")
        }
        if (options.maxRequestUsd > 0 && input.estimatedRequestUsd > options.maxRequestUsd) {
          return deny(
            `estimated request cost $${input.estimatedRequestUsd.toFixed(4)} exceeds maxRequestUsd $${options.maxRequestUsd.toFixed(4)}`,
          )
        }

        const localRemainingUsd = Math.max(0, options.maxSpendUsd - state.localSpentUsd - activeReservedUsd)

        let effectiveRemainingUsd = localRemainingUsd
        const externalPresent = asRecord(asRecord(input.rawExport)?.providers)?.openrouter !== undefined
        if (external.status === "ok" && external.remainingAllowanceUsd !== null) {
          const sinceExport = state.entries
            .filter((entry) => entry.recordedAt >= (external.fetchedAt ?? 0))
            .reduce((sum, entry) => sum + entry.amountUsd, 0)
          const externalRemaining = Math.max(0, external.remainingAllowanceUsd - sinceExport - activeReservedUsd)
          effectiveRemainingUsd = Math.min(localRemainingUsd, externalRemaining)
        } else if (external.status === "ok" && external.unlimited) {
          effectiveRemainingUsd = localRemainingUsd
        } else if (options.requireExportAllowance || externalPresent) {
          return deny(`cannot verify external OpenRouter budget: ${external.reason}`, 0)
        }

        if (input.estimatedRequestUsd > effectiveRemainingUsd) {
          return deny(
            `estimated cost $${input.estimatedRequestUsd.toFixed(4)} exceeds remaining conservative budget $${effectiveRemainingUsd.toFixed(4)}`,
            effectiveRemainingUsd,
          )
        }

        counter += 1
        const reservationID = `res_${currentNow}_${counter}`
        const reservation: SpendReservation = {
          id: reservationID,
          sessionID: input.sessionID,
          ref: input.ref,
          amountUsd: input.estimatedRequestUsd,
          createdAt: currentNow,
          expiresAt: currentNow + RESERVATION_TTL_MS,
        }
        await writeState({
          ...state,
          reservations: [...state.reservations, reservation],
        })

        return {
          allowed: true,
          reason: `reserved $${input.estimatedRequestUsd.toFixed(4)} against $${effectiveRemainingUsd.toFixed(4)} remaining budget`,
          configuredBudgetUsd: options.maxSpendUsd,
          localSpentUsd: state.localSpentUsd,
          activeReservedUsd: activeReservedUsd + input.estimatedRequestUsd,
          estimatedRequestUsd: input.estimatedRequestUsd,
          pricingComplete: input.pricingComplete,
          external,
          effectiveRemainingUsd,
          reservationID,
        }
      }),

    settle: (reservationID, actualUsd) =>
      withLock(async () => {
        const state = await readState()
        const reservation = state.reservations.find((item) => item.id === reservationID)
        if (!reservation) return
        const finalCost =
          actualUsd !== undefined && Number.isFinite(actualUsd) && actualUsd >= 0
            ? actualUsd
            : reservation.amountUsd
        const nextEntry: SpendEntry = {
          amountUsd: finalCost,
          recordedAt: now(),
          sessionID: reservation.sessionID,
          ref: reservation.ref,
          actual: actualUsd !== undefined && Number.isFinite(actualUsd) && actualUsd >= 0,
        }
        await writeState({
          localSpentUsd: state.localSpentUsd + finalCost,
          entries: [...state.entries, nextEntry],
          reservations: state.reservations.filter((item) => item.id !== reservationID),
        })
      }),

    release: (reservationID) =>
      withLock(async () => {
        const state = await readState()
        const remaining = state.reservations.filter((item) => item.id !== reservationID)
        if (remaining.length === state.reservations.length) return
        await writeState({ ...state, reservations: remaining })
      }),

    releaseSession: (sessionID) =>
      withLock(async () => {
        const state = await readState()
        const remaining = state.reservations.filter((item) => item.sessionID !== sessionID)
        if (remaining.length === state.reservations.length) return
        await writeState({ ...state, reservations: remaining })
      }),

    inspect: () => withLock(readState),
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}
