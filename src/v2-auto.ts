import { Model, Provider, type Plugin } from "@opencode/plugin"
import { classifyRoute, requirementsFromRoute } from "./classifier.ts"
import {
  VIRTUAL_MODEL_ID,
  VIRTUAL_PROVIDER_ID,
  formatModelRef,
  parseModelRef,
  resolveOptions,
  sameModelRef,
} from "./config.ts"
import { JevClient } from "./jev.ts"
import { createExportQuotaLedger, quotaForModel, readQuotaExport } from "./quota/opencode-export.ts"
import type { ModelQuotaSnapshot, QuotaExportOptions } from "./quota/opencode-export.ts"
import { TIER_ORDER, type CapabilityTier, type CatalogModel, type QuotaLedger, type RoutableModel, type RoutingDecision, type TaskRequirements } from "./routing/contracts.ts"
import { isPotentiallyBillable, requestMeteredAuthorization } from "./routing/authorization.ts"
import { compileExclusions } from "./routing/exclude.ts"
import { discoverFallbackCandidates, type FallbackCandidate } from "./routing/fallback.ts"
import { createProviderHealth, type ProviderHealth } from "./routing/health.ts"
import { classifyTaskLocally, type LocalPromptAttachment } from "./routing/local-classifier.ts"
import { profileResolver } from "./routing/profile-source.ts"
import { createReferenceLoader } from "./routing/reference.ts"
import { buildRoutingExplanation, selectModel, type RoutingExplanation, type SelectOptionOverrides } from "./routing/select.ts"
import { createSpendingController, estimateFallbackRequestCostUsd, type SpendingController } from "./routing/spending.ts"
import { createSpeedTracker } from "./routing/speed.ts"
import type { Trace } from "./trace.ts"
import type { ModelRef, ResolvedOptions } from "./types.ts"
import {
  determineAutoMode,
  emitDiagnosticNotice,
  formatAutoStatusReport,
  formatDryRunReport,
  formatRouterExplainReport,
  hasRouterReportText,
  isDiagnosticReportPrompt,
  ROUTER_REPORT_METADATA_KEY,
  readSpendingSummary,
  summarizeQuotaSnapshot,
  withoutRouterReports,
  type AutoStatusSnapshot,
  type DiagnosticHookMessage,
  type DryRunResult,
} from "./v2-diagnostics.ts"
import { createFailoverHook, hasCurrentTurnSideEffects, type RetryEvent } from "./v2-failover.ts"
import { createStepSpeedObserver, SPEED_STORAGE_KEY } from "./v2-speed.ts"

const AUTO_MODEL = { providerID: VIRTUAL_PROVIDER_ID, id: VIRTUAL_MODEL_ID }
const ACP_PROVIDER_ID = "antigravity-acp"
const ACP_PACKAGE = "aisdk:antigravity-acp"
const DEFAULT_SUPPORTED_PROVIDERS = new Set(["openai", ACP_PROVIDER_ID, "github-copilot"])
const DISALLOWED_SUBSCRIPTION_PROVIDERS = new Set(["openrouter", VIRTUAL_PROVIDER_ID])
const DEFAULT_CONTEXT_LIMIT = 128_000
const DEFAULT_OUTPUT_LIMIT = 16_384
const EPOCH_MS_THRESHOLD = 1e12

// OpenCode scopes storage by plugin ID, shared by its location instances.
const pendingSessionOperations = new Map<string, Promise<void>>()

type ModelOptions = ResolvedOptions["routing"]["models"]
type HostModelEntry = Awaited<ReturnType<Plugin.Context["model"]["list"]>>["data"][number]

interface CandidateSpec {
  readonly kind: "ref"
  readonly ref: ModelRef
}

interface WildcardSpec {
  readonly kind: "wildcard"
  readonly providerID?: string
}

type ParsedCandidate = CandidateSpec | WildcardSpec

interface PersistedRouteState {
  readonly model: ModelRef
  readonly selectedAt: number
  readonly lastDecision?: RoutingExplanation
}

interface TurnFailoverState {
  readonly visited: Set<string>
  attempts: number
  lastRequirements?: TaskRequirements
}

interface ActiveReservation {
  readonly reservationID: string
  accumulatedCostUsd: number
  hasActualCost: boolean
}

const EMPTY_LEDGER: QuotaLedger = {
  pools: () => [],
  pool: () => undefined,
  pressure: (poolID) => ({
    poolID,
    known: false,
    worstUsedPercent: null,
    headroomRatio: null,
    status: "unknown",
    nextResetAt: null,
  }),
  subscriptions: () => [],
  refresh: async () => {},
  dispose: () => {},
}

export async function setupAutoRouting(
  ctx: Plugin.Context,
  options: ModelOptions,
  trace: Trace,
  fullOptions: ResolvedOptions = resolveOptions(ctx.options, "v2"),
): Promise<(() => void) | undefined> {
  const hasFallback = options.fallback.free.enabled || options.fallback.openrouter.enabled
  if (!options.enabled || (options.candidates.length === 0 && !options.discover && !hasFallback)) return
  const supportedProviders = resolveSupportedProviders(options)
  const parsedCandidates = options.candidates.map((value) => parseCandidateEntry(value, supportedProviders))
  const isExcluded = compileExclusions(options.exclude)
  const loadReference = createReferenceLoader(options.referenceCatalog)
  const speed = createSpeedTracker(await ctx.storage.get(SPEED_STORAGE_KEY).catch(() => undefined))
  const observeSpeed = createStepSpeedObserver(speed, () => {
    void ctx.storage.set(SPEED_STORAGE_KEY, speed.state()).catch(() => undefined)
  })
  const health = createProviderHealth(Date.now, options.failover.providerCooldownSeconds * 1_000, {
    modelCooldownMs: options.failover.modelCooldownSeconds * 1_000,
    providerCooldownMs: options.failover.providerCooldownSeconds * 1_000,
    quotaCooldownMs: options.failover.quotaCooldownSeconds * 1_000,
    authCooldownMs: options.failover.authCooldownSeconds * 1_000,
  })
  const spending = createSpendingController(ctx.storage, options.spending)
  const turnFailover = new Map<string, TurnFailoverState>()
  const activeReservations = new Map<string, ActiveReservation>()
  const controller = new AbortController()

  await registerAutoModel(ctx)
  await ctx.command.transform((editor) => {
    editor.add({
      name: "auto-off",
      description: "Turn off Auto routing and keep the current model",
      execute: ({ sessionID }) => inSession(sessionID, async () => {
        const { model } = await ctx.session.get({ sessionID })
        if (model && sameModelRef(normalizeRef(model), AUTO_MODEL)) {
          throw new Error("Select a real model in the model picker to leave Auto.")
        }
        turnFailover.delete(sessionID)
        activeReservations.delete(sessionID)
        await spending.releaseSession(sessionID)
        await ctx.storage.remove(stateKey(sessionID))
      }),
    })
    editor.add({
      name: "auto-status",
      description: "Inspect Auto routing status, candidate quotas, cooldowns, and fallback settings",
      execute: async ({ sessionID }) => {
        let report = ""
        await inSession(sessionID, async () => {
          const snapshot = await collectAutoStatus({
            ctx,
            sessionID,
            options,
            parsedCandidates,
            supportedProviders,
            isExcluded,
            health,
            spending,
          })
          report = formatAutoStatusReport(snapshot)
        })
        await emitDiagnosticNotice(ctx, sessionID, "auto-status", "Model Router — Auto Status", report, trace)
      },
    })
    editor.add({
      name: "router-explain",
      description: "Explain the most recent Auto model routing decision for this session",
      execute: async ({ sessionID }) => {
        let report = ""
        await inSession(sessionID, async () => {
          const persisted = await ctx.storage.get(stateKey(sessionID)).then(readRoute, () => undefined)
          report = formatRouterExplainReport(persisted?.lastDecision ?? null)
        })
        await emitDiagnosticNotice(ctx, sessionID, "router-explain", "Model Router — Decision Explanation", report, trace)
      },
    })
    editor.add({
      name: "router-dry-run",
      description: "Evaluate Auto routing for a prompt without switching models or calling inference",
      execute: async ({ sessionID, prompt }) => {
        let report = ""
        await inSession(sessionID, async () => {
          const sampleText = prompt?.text?.trim() || "Review src/index.ts and fix any bugs"
          const session = await ctx.session.get({ sessionID })
          const selected = session.model ? normalizeRef(session.model) : undefined
          const persisted = await ctx.storage.get(stateKey(sessionID)).then(readRoute, () => undefined)
          const isAutoOwned = Boolean(
            selected &&
              (sameModelRef(selected, AUTO_MODEL) || (persisted && sameModelRef(selected, persisted.model))),
          )
          const incumbent = isAutoOwned && selected && !sameModelRef(selected, AUTO_MODEL) ? selected : undefined
          const requirements = await classifyPrompt(
            ctx,
            sessionID,
            session,
            { prompt: { ...prompt, text: sampleText } },
            options,
            fullOptions,
            trace,
          )
          const result = await selectTarget({
            ctx,
            options,
            parsedCandidates,
            supportedProviders,
            isExcluded,
            loadReference,
            speed,
            health,
            spending,
            requirements,
            ...(incumbent ? { incumbent } : {}),
            dryRun: true,
            trace,
            sessionID,
          })
          const dryRun: DryRunResult = result
            ? {
                target: result.target,
                tier: result.tier,
                requiresMeteredAuthorization: result.requiresMeteredAuthorization,
                explanation: result.explanation,
              }
            : {
                target: null,
                tier: "none",
                requiresMeteredAuthorization: false,
                explanation: null,
                error: "no eligible candidate found",
              }
          report = formatDryRunReport(sampleText, dryRun)
        })
        await emitDiagnosticNotice(ctx, sessionID, "router-dry-run", "Model Router — Dry Run", report, trace)
      },
    })
  })

  await ctx.session.hook("prompt", (promptEvent) => {
    if (controller.signal.aborted || isDiagnosticReportPrompt(promptEvent)) return
    return inSession(promptEvent.sessionID, async () => {
      const { sessionID } = promptEvent
      if (controller.signal.aborted) return
    const session = await ctx.session.get({ sessionID })
    if (session.parentID || !session.model) return

    const selected = normalizeRef(session.model)
    const key = stateKey(sessionID)
    const explicitlyAuto = sameModelRef(selected, AUTO_MODEL)
    let lastRouted: PersistedRouteState | undefined
    if (!explicitlyAuto) {
      lastRouted = await ctx.storage.get(key).then(readRoute, () => {
        trace("v2 Auto state unreadable", { sessionID })
        return undefined
      })
      if (!lastRouted) return
      if (!sameModelRef(selected, lastRouted.model)) {
        turnFailover.delete(sessionID)
        await ctx.storage.remove(key)
        return
      }
    }

    // Release any lingering reservations for this session (including after abnormal termination).
    const previousReservation = activeReservations.get(sessionID)
    if (previousReservation) {
      activeReservations.delete(sessionID)
    }
    await spending.releaseSession(sessionID)

    const requirements = await classifyPrompt(ctx, sessionID, session, promptEvent, options, fullOptions, trace)
    turnFailover.set(sessionID, { visited: new Set(), attempts: 0, lastRequirements: requirements })

    const incumbent = explicitlyAuto ? undefined : selected
    const selection = await selectTarget({
      ctx,
      options,
      parsedCandidates,
      supportedProviders,
      isExcluded,
      loadReference,
      speed,
      health,
      spending,
      requirements,
      ...(incumbent ? { incumbent } : {}),
      signal: controller.signal,
      trace,
      sessionID,
    })

    const latest = await ctx.session.get({ sessionID })
    if (controller.signal.aborted || !latest.model || !sameModelRef(selected, normalizeRef(latest.model))) {
      if (selection?.reservationID) await spending.release(selection.reservationID)
      return
    }
    if (!selection?.target) {
      throw new Error("Auto has no eligible model. Check provider sign-ins and the OpenCode Quota export (v3, enabled, and fresh), or select a model manually.")
    }

    const { target, explanation, reservationID } = selection
    trace("v2 Auto decision", explanation as unknown as Record<string, unknown>)

    if (sameModelRef(target, selected)) {
      if (reservationID) {
        activeReservations.set(sessionID, { reservationID, accumulatedCostUsd: 0, hasActualCost: false })
      }
      if (lastRouted) {
        await ctx.storage.set(key, {
          model: lastRouted.model,
          selectedAt: lastRouted.selectedAt,
          lastDecision: explanation,
        } as unknown as Parameters<typeof ctx.storage.set>[1])
      }
      return
    }

    try {
      await ctx.session.switchModel({ sessionID, model: target })
    } catch (error) {
      if (reservationID) await spending.release(reservationID)
      throw error
    }
    const applied = await ctx.session.get({ sessionID })
    if (!applied.model || !sameModelRef(normalizeRef(applied.model), target)) {
      if (reservationID) await spending.release(reservationID)
      return
    }
    if (reservationID) {
      activeReservations.set(sessionID, { reservationID, accumulatedCostUsd: 0, hasActualCost: false })
    }
    await ctx.storage.set(key, {
      model: { ...target },
      selectedAt: applied.time.updated,
      lastDecision: explanation,
    } as unknown as Parameters<typeof ctx.storage.set>[1])
    trace("v2 Auto switched", { sessionID, model: formatModelRef(target), summary: explanation.summary })
    })
  })

  for (const hookName of ["context", "compaction", "generate"] as const) {
    await ctx.session.hook(hookName, (event) => {
      event.messages = withoutRouterReports(
        event.messages as unknown as readonly DiagnosticHookMessage[],
      ) as unknown as typeof event.messages
    })
  }
  await ctx.session.hook("title", (event) => {
    const messages = event.messages as unknown as readonly DiagnosticHookMessage[]
    if (
      !messages.some(
        (message) =>
          message.role === "user" &&
          (message.metadata?.[ROUTER_REPORT_METADATA_KEY] !== undefined || message.content.some(hasRouterReportText)),
      )
    ) return
    const filtered = withoutRouterReports(messages)
    event.messages = filtered as unknown as typeof event.messages
    const textLeft = filtered.some((message) =>
      message.content.some((part) => part.type === "text" && typeof part.text === "string" && part.text.trim() !== ""),
    )
    if (!textLeft) event.result = ""
  })

  if (options.failover.enabled) {
    const quotaOpts = quotaOptionsOf(options)
    const failoverHook = createFailoverHook({
      health,
      maxRetries: options.failover.maxRetries,
      isRoutedModel: async (sessionID, model) => {
        const route = readRoute(await ctx.storage.get(stateKey(sessionID)).catch(() => undefined))
        if (!route) return false
        return route.model.providerID === model.providerID && route.model.id === model.id
      },
      poolIDFor: (model) => {
        const dummySnapshot = quotaForModel(undefined, model, quotaOpts)
        if (dummySnapshot.exportProviderID === "google-agy") {
          const lower = model.id.toLowerCase()
          if (lower.includes("gemini")) return "google-agy:gemini"
          if (/claude|\bgpt\b/.test(lower)) return "google-agy:claude_gpt"
          return `google-agy:${lower}`
        }
        return dummySnapshot.exportProviderID
      },
      canReplayTurn: async (sessionID) => {
        if (typeof ctx.session.context !== "function") return { safe: true }
        try {
          const messages = await ctx.session.context({ sessionID })
          return hasCurrentTurnSideEffects(messages)
        } catch {
          return { safe: true }
        }
      },
      beginFailoverAttempt: (sessionID, failed) => {
        const state = turnFailover.get(sessionID) ?? { visited: new Set(), attempts: 0 }
        turnFailover.set(sessionID, state)
        state.visited.add(`${failed.providerID}/${failed.id}`)
        if (state.attempts >= options.failover.maxRetries) {
          return { allowed: false, attempt: state.attempts, reason: `maxRetries (${options.failover.maxRetries}) reached` }
        }
        state.attempts += 1
        return { allowed: true, attempt: state.attempts }
      },
      reroute: async (sessionID) => {
        const state = turnFailover.get(sessionID)
        const route = readRoute(await ctx.storage.get(stateKey(sessionID)).catch(() => undefined))
        const requirements =
          state?.lastRequirements ??
          requirementsFromRoute(
            { complexity: "normal", complexityProbability: 0.78, deepReasoning: 0.15, highRisk: 0.05, research: 0.1 },
            fullOptions,
            { estimatedInputTokens: 512, estimatedOutputTokens: 2_000, estimatedTurns: 3, needsTools: true, needsVision: false },
          )
        const selection = await selectTarget({
          ctx,
          options,
          parsedCandidates,
          supportedProviders,
          isExcluded,
          loadReference,
          speed,
          health,
          spending,
          requirements,
          ...(state?.visited ? { visitedModels: state.visited } : {}),
          signal: controller.signal,
          trace,
          sessionID,
        })
        if (!selection) {
          return { kind: "unroutable", directive: "No alternative healthy model available.", details: {} }
        }
        return {
          kind: "routed",
          target: selection.target,
          decision: {
            reason: selection.explanation.reason,
            considered: selection.explanation.candidates,
          },
          directive: selection.explanation.summary,
          relaxedNote: selection.explanation.relaxedFrom
            ? `Quality floor relaxed from ${selection.explanation.relaxedFrom}`
            : undefined,
          ...(selection.reservationID ? { reservationID: selection.reservationID } : {}),
        } as unknown as Parameters<Parameters<typeof createFailoverHook>[0]["switchTo"]>[1]
      },
      switchTo: async (sessionID, outcome) => {
        const reservationID = (outcome as { reservationID?: string }).reservationID
        const prev = activeReservations.get(sessionID)
        if (prev) {
          activeReservations.delete(sessionID)
          await spending.release(prev.reservationID)
        }
        try {
          await ctx.session.switchModel({ sessionID, model: outcome.target })
        } catch {
          if (reservationID) await spending.release(reservationID)
          return false
        }
        const applied = await ctx.session.get({ sessionID })
        if (!applied.model || !sameModelRef(normalizeRef(applied.model), outcome.target)) {
          if (reservationID) await spending.release(reservationID)
          return false
        }
        if (reservationID) {
          activeReservations.set(sessionID, { reservationID, accumulatedCostUsd: 0, hasActualCost: false })
        }
        const route = readRoute(await ctx.storage.get(stateKey(sessionID)).catch(() => undefined))
        await ctx.storage.set(stateKey(sessionID), {
          model: { ...outcome.target },
          selectedAt: applied.time.updated,
          ...(route?.lastDecision ? { lastDecision: route.lastDecision } : {}),
        } as unknown as Parameters<typeof ctx.storage.set>[1])
        return true
      },
      trace,
    })

    await ctx.session.hook("retry", (event) => inSession(event.sessionID, async () => {
      if (controller.signal.aborted) return
      await failoverHook(event as unknown as RetryEvent)
    }))
  }

  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({
        types: ["session.model.selected", "session.deleted", "session.step.started", "session.step.ended", "session.idle"],
        signal: controller.signal,
      })) {
        if (controller.signal.aborted) break
        if (event.type === "session.step.started") {
          observeSpeed(event)
          continue
        }
        if (event.type === "session.step.ended") {
          observeSpeed(event)
          const stepSessionID = event.data.sessionID
          const active = activeReservations.get(stepSessionID)
          if (active) {
            if (typeof event.data.cost === "number" && Number.isFinite(event.data.cost) && event.data.cost >= 0) {
              active.accumulatedCostUsd += event.data.cost
              active.hasActualCost = true
            }
            if (event.data.finish !== "tool-calls" && event.data.finish !== "error") {
              activeReservations.delete(stepSessionID)
              await spending.settle(active.reservationID, active.hasActualCost ? active.accumulatedCostUsd : undefined)
            }
          }
          continue
        }
        if (event.type === "session.idle") {
          const idleSessionID = event.data.sessionID
          const active = activeReservations.get(idleSessionID)
          if (active) {
            activeReservations.delete(idleSessionID)
            if (active.hasActualCost) {
              await spending.settle(active.reservationID, active.accumulatedCostUsd)
            } else {
              await spending.release(active.reservationID)
            }
          }
          continue
        }
        const sessionID = event.data.sessionID
        try {
          await inSession(sessionID, async () => {
            if (event.type === "session.deleted") {
              turnFailover.delete(sessionID)
              activeReservations.delete(sessionID)
              await spending.releaseSession(sessionID)
            }
            const key = stateKey(sessionID)
            const route = readRoute(await ctx.storage.get(key))
            if (!route) return
            if (event.type === "session.deleted" || (
              event.created >= route.selectedAt &&
              event.data.previous && sameModelRef(normalizeRef(event.data.previous), route.model) &&
              !sameModelRef(normalizeRef(event.data.model), route.model)
            )) {
              turnFailover.delete(sessionID)
              await ctx.storage.remove(key)
            }
          })
        } catch {
          trace("v2 Auto state cleanup failed", { sessionID })
        }
      }
    } catch {
      if (!controller.signal.aborted) trace("v2 Auto selection event stream stopped", {})
    }
  })()

  return () => controller.abort()
}

/** Serialize prompt admission, opt-out, retry, and cleanup for the same session. */
async function inSession(sessionID: string, run: () => Promise<void>): Promise<void> {
  const work = (pendingSessionOperations.get(sessionID) ?? Promise.resolve()).then(run)
  const settled = work.catch(() => undefined)
  pendingSessionOperations.set(sessionID, settled)
  try {
    await work
  } finally {
    if (pendingSessionOperations.get(sessionID) === settled) pendingSessionOperations.delete(sessionID)
  }
}

function resolveSupportedProviders(options: ModelOptions): ReadonlySet<string> {
  const providers = new Set(DEFAULT_SUPPORTED_PROVIDERS)
  for (const [runtime, target] of Object.entries({ ...options.providerPools, ...options.quota.providers })) {
    const normalizedRuntime = runtime.trim()
    const normalizedTarget = target.trim().toLowerCase()
    if (normalizedRuntime && !DISALLOWED_SUBSCRIPTION_PROVIDERS.has(normalizedRuntime) && !DISALLOWED_SUBSCRIPTION_PROVIDERS.has(normalizedTarget)) {
      providers.add(normalizedRuntime)
    }
  }
  for (const [alias, target] of Object.entries(options.providerAliases)) {
    const normalizedAlias = alias.trim()
    const normalizedTarget = target.trim()
    if (normalizedAlias && !DISALLOWED_SUBSCRIPTION_PROVIDERS.has(normalizedAlias) && providers.has(normalizedTarget)) {
      providers.add(normalizedAlias)
    }
  }
  return providers
}

function parseCandidateEntry(value: string, supportedProviders: ReadonlySet<string>): ParsedCandidate {
  const trimmed = value.trim()
  if (trimmed === "*") return { kind: "wildcard" }
  if (trimmed.endsWith("/*")) {
    const providerID = trimmed.slice(0, -2).trim()
    if (!providerID || DISALLOWED_SUBSCRIPTION_PROVIDERS.has(providerID) || !supportedProviders.has(providerID)) {
      throw new Error(`Auto routing does not support ${providerID || trimmed}. Configure an OpenAI, Antigravity ACP, or GitHub Copilot model.`)
    }
    return { kind: "wildcard", providerID }
  }
  const ref = normalizeRef(parseModelRef(trimmed))
  if (DISALLOWED_SUBSCRIPTION_PROVIDERS.has(ref.providerID) || !supportedProviders.has(ref.providerID)) {
    throw new Error(`Auto routing does not support ${ref.providerID}. Configure an OpenAI, Antigravity ACP, or GitHub Copilot model.`)
  }
  return { kind: "ref", ref }
}

async function classifyPrompt(
  ctx: Plugin.Context,
  sessionID: string,
  session: Awaited<ReturnType<Plugin.Context["session"]["get"]>>,
  promptEvent: {
    readonly prompt?: {
      readonly text?: string | undefined
      readonly files?: readonly LocalPromptAttachment[] | undefined
      readonly skills?: readonly unknown[] | undefined
    }
  },
  options: ModelOptions,
  fullOptions: ResolvedOptions,
  trace: Trace,
): Promise<TaskRequirements> {
  const promptText = promptEvent.prompt?.text ?? ""
  const files = promptEvent.prompt?.files
  const skillsCount = promptEvent.prompt?.skills?.length ?? 0
  const { contextTokens, priorTurnCount } = await estimateSessionContext(ctx, sessionID, session)
  const local = classifyTaskLocally({
    promptText,
    files,
    skillsCount,
    sessionContextTokens: contextTokens,
    priorTurnCount,
    agent: session.agent,
  })

  if (options.classifier === "external" && fullOptions.decision.enabled) {
    try {
      const jev = new JevClient(fullOptions)
      const externalRoute = await classifyRoute(jev, fullOptions, promptText)
      return requirementsFromRoute(externalRoute, fullOptions, {
        ...local.context,
        classificationSource: "external",
      })
    } catch {
      trace("v2 external classifier failed, falling back to local", { sessionID })
    }
  }

  return requirementsFromRoute(local.route, fullOptions, local.context)
}

async function estimateSessionContext(
  ctx: Plugin.Context,
  sessionID: string,
  session: Awaited<ReturnType<Plugin.Context["session"]["get"]>>,
): Promise<{ contextTokens: number; priorTurnCount: number }> {
  if (typeof ctx.session.context === "function") {
    try {
      const messages = await ctx.session.context({ sessionID })
      if (Array.isArray(messages) && messages.length > 0) {
        const assistantMessages = messages.filter((entry) => entry && typeof entry === "object" && (entry as { type?: unknown }).type === "assistant")
        const latest = assistantMessages[assistantMessages.length - 1] as {
          tokens?: { input?: number; output?: number; cache?: { read?: number; write?: number } }
        } | undefined
        const t = latest?.tokens
        if (t) {
          const total = (t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0) + (t.output ?? 0)
          if (Number.isFinite(total) && total > 0) {
            return { contextTokens: total, priorTurnCount: messages.length }
          }
        }
        const approxChars = JSON.stringify(messages).length
        return { contextTokens: Math.ceil(approxChars / 4), priorTurnCount: messages.length }
      }
    } catch {
      // Fall back to session summary metadata when session.context is unavailable.
    }
  }

  const summaryTokens = (session as { tokens?: { input?: number; cache?: { read?: number; write?: number } } }).tokens
  if (summaryTokens) {
    const total = (summaryTokens.input ?? 0) + (summaryTokens.cache?.read ?? 0) + (summaryTokens.cache?.write ?? 0)
    if (Number.isFinite(total) && total > 0) {
      return { contextTokens: total, priorTurnCount: 1 }
    }
  }
  return { contextTokens: 0, priorTurnCount: 0 }
}

function quotaOptionsOf(options: ModelOptions): QuotaExportOptions {
  return {
    ...(options.quota.exportPath ? { path: options.quota.exportPath } : {}),
    maxAgeSeconds: options.quota.maxAgeSeconds,
    safetyMargin: options.safetyMargin,
    reserves: options.quota.reserves,
    providers: { ...options.providerPools, ...options.quota.providers },
    aliases: options.providerAliases,
  }
}

interface SelectTargetInput {
  readonly ctx: Plugin.Context
  readonly options: ModelOptions
  readonly parsedCandidates: readonly ParsedCandidate[]
  readonly supportedProviders: ReadonlySet<string>
  readonly isExcluded: ReturnType<typeof compileExclusions>
  readonly loadReference: ReturnType<typeof createReferenceLoader>
  readonly speed: ReturnType<typeof createSpeedTracker>
  readonly health: ProviderHealth
  readonly spending: SpendingController
  readonly requirements: TaskRequirements
  readonly incumbent?: ModelRef
  readonly visitedModels?: ReadonlySet<string>
  readonly dryRun?: boolean
  readonly signal?: AbortSignal
  readonly trace: Trace
  readonly sessionID: string
}

interface SelectTargetOutput {
  readonly target: ModelRef
  readonly tier: "subscription" | "free" | "openrouter"
  readonly requiresMeteredAuthorization: boolean
  readonly explanation: RoutingExplanation
  readonly reservationID?: string
}

type CatalogEntry = {
  readonly key: string
  readonly ref: string
  readonly candidateRef: ModelRef
  readonly catalog: CatalogModel
  readonly wireModelID?: string
  readonly pinnedVariant?: string
}

async function selectTarget(
  input: SelectTargetInput,
): Promise<SelectTargetOutput | undefined> {
  const { ctx, options, parsedCandidates, supportedProviders, isExcluded, health, spending, requirements, incumbent, visitedModels, dryRun, signal, trace, sessionID } = input

  let models: readonly HostModelEntry[]
  try {
    ;({ data: models } = await ctx.model.list())
  } catch (error) {
    trace("v2 model catalog unavailable", { sessionID, reason: error instanceof Error ? error.message : String(error) })
    return
  }

  const quotaOptions = quotaOptionsOf(options)
  let quotaDocument: unknown
  let quotaError: string | undefined
  if (!options.quota.enabled) {
    quotaError = "quota gating is disabled; unknown quota is not treated as unlimited"
    trace("v2 Auto candidates skipped", { sessionID, reason: quotaError })
  } else {
    try {
      quotaDocument = await readQuotaExport(quotaOptions.path)
    } catch (error) {
      quotaError = error instanceof Error ? error.message : String(error)
      trace("v2 quota export unavailable", { sessionID, reason: quotaError })
    }
  }

  const reference = await input.loadReference().catch(() => ({ byModel: new Map(), byFamily: new Map() }))
  const exclusions: Array<{ readonly ref: string; readonly reason: string; readonly quotaStatus: "unknown" }> = []

  // --- Tier 1: Subscription models ---
  if (quotaDocument !== undefined && (parsedCandidates.length > 0 || options.discover)) {
    const expandedRefs = expandCandidateRefs(parsedCandidates, options.discover, models, supportedProviders)
    const { entries: catalogEntries, exclusions: catExcl } = filterCatalogEntries(expandedRefs, models, isExcluded, trace, sessionID)
    exclusions.push(...catExcl)

    if (catalogEntries.length > 0) {
      const ledger = createExportQuotaLedger(
        quotaDocument,
        catalogEntries.map((entry) => entry.candidateRef),
        quotaOptions,
      )

      const quotaSnapshots: Record<string, ModelQuotaSnapshot> = {}
      const quotaSafeEntries: CatalogEntry[] = []
      const quotaFailedEntries: CatalogEntry[] = []
      for (const entry of catalogEntries) {
        const snapshot = ledger.snapshotFor(entry.candidateRef)
        quotaSnapshots[`${entry.candidateRef.providerID}/${entry.candidateRef.id}`] = snapshot
        traceQuotaDecision(trace, sessionID, entry.candidateRef, snapshot)
        if (snapshot.status === "available" || snapshot.status === "unrestricted") {
          quotaSafeEntries.push(entry)
        } else {
          quotaFailedEntries.push(entry)
        }
      }

      const checkedConnections = new Map<string, boolean>()
      const eligibleEntries: CatalogEntry[] = []
      for (const entry of quotaSafeEntries) {
        const { providerID, id } = entry.candidateRef
        const baseRef = `${providerID}/${id}`
        if (visitedModels?.has(baseRef)) {
          exclusions.push({ ref: entry.ref, reason: "already failed during this turn", quotaStatus: "unknown" })
          continue
        }
        const poolID = ledger.poolIDFor(entry.candidateRef)
        const cooldown = health.isTargetCoolingDown({ providerID, id, poolID })
        if (cooldown.coolingDown) {
          exclusions.push({ ref: entry.ref, reason: `${cooldown.scope} cooldown (${cooldown.reason ?? "recent failure"})`, quotaStatus: "unknown" })
          continue
        }
        if (providerID !== ACP_PROVIDER_ID) {
          if (!checkedConnections.has(providerID)) {
            const connection = await ctx.integration.connection.active(providerID).catch(() => undefined)
            checkedConnections.set(providerID, connection?.type === "credential" && connection.method === "oauth" && !connection.status)
          }
          if (!checkedConnections.get(providerID)) {
            exclusions.push({ ref: entry.ref, reason: "provider has no active OAuth connection", quotaStatus: "unknown" })
            trace("v2 Auto candidate skipped", { sessionID, model: entry.ref, reason: "provider has no active OAuth connection" })
            continue
          }
        }
        eligibleEntries.push(entry)
      }

      const { wireModelIDs, pinnedVariants } = metadataMaps(eligibleEntries)
      const resolveProfile = profileResolver({
        reference,
        speed: input.speed,
        now: Date.now,
        overrides: options.profiles,
        wireModelIDs,
      })
      const buildRoutable = (entries: readonly CatalogEntry[]): RoutableModel[] =>
        entries.map((entry) => {
          const poolID = ledger.poolIDFor(entry.candidateRef)
          const snapshot = quotaSnapshots[`${entry.candidateRef.providerID}/${entry.candidateRef.id}`]
          return {
            key: entry.key,
            ref: entry.ref,
            catalog: entry.catalog,
            route: {
              id: snapshot?.exportProviderID ?? entry.candidateRef.providerID,
              label: snapshot?.exportProviderID ?? entry.candidateRef.providerID,
              poolID,
              providerIDs: [entry.candidateRef.providerID],
              usageEntryIDs: [],
              connection: { requireOAuth: entry.candidateRef.providerID !== ACP_PROVIDER_ID },
            },
            profile: resolveProfile(entry.catalog),
          }
        })

      const allCandidates = [...buildRoutable(eligibleEntries), ...buildRoutable(quotaFailedEntries)]
      if (allCandidates.length > 0) {
        const selectOverrides: SelectOptionOverrides = {
          safetyMargin: options.safetyMargin,
          thresholds: options.thresholds,
          strictQuota: true,
          quotaSnapshots,
          ...(incumbent ? { incumbent } : {}),
          stickiness: options.stickiness,
          scoring: options.scoring,
          pinnedVariants,
        }
        const decision = selectWithFloorRelaxation(requirements, allCandidates, ledger, selectOverrides)
        const explanation = augmentExclusions(buildRoutingExplanation(decision, requirements), exclusions)
        if (decision.selected) {
          return {
            target: {
              providerID: decision.selected.catalog.providerID,
              id: decision.selected.catalog.modelID,
              ...(decision.variant ? { variant: decision.variant } : {}),
            },
            tier: "subscription",
            requiresMeteredAuthorization: false,
            explanation,
          }
        }
        for (const excl of explanation.exclusions) {
          exclusions.push({ ref: excl.ref, reason: excl.reason, quotaStatus: "unknown" })
        }
      }
    }
  }

  // --- Tier 2 & Tier 3: Optional fallback (free first, then strictly opt-in OpenRouter) ---
  const fallback = discoverFallbackCandidates(models, options.fallback, isExcluded)

  if (options.fallback.free.enabled && fallback.free.length > 0) {
    const freeResult = await selectFallbackTier({
      ctx,
      options,
      candidates: fallback.free,
      models,
      isExcluded,
      reference,
      speed: input.speed,
      health,
      requirements,
      ...(incumbent ? { incumbent } : {}),
      ...(visitedModels ? { visitedModels } : {}),
      exclusions,
      trace,
      sessionID,
    })
    if (freeResult) {
      return {
        ...freeResult,
        tier: "free",
        requiresMeteredAuthorization: false,
      }
    }
  }

  if (options.fallback.openrouter.enabled && fallback.openrouter.length > 0) {
    if (!options.spending.enabled) {
      const reason = "OpenRouter paid fallback skipped: routing.models.spending.enabled is false"
      trace("v2 Auto OpenRouter blocked", { sessionID, reason })
      exclusions.push({ ref: "openrouter/*", reason, quotaStatus: "unknown" })
      return
    }
    const openrouterResult = await selectOpenRouterTier({
      ctx,
      options,
      candidates: fallback.openrouter,
      models,
      isExcluded,
      reference,
      speed: input.speed,
      health,
      spending,
      quotaDocument,
      requirements,
      ...(incumbent ? { incumbent } : {}),
      ...(visitedModels ? { visitedModels } : {}),
      ...(dryRun !== undefined ? { dryRun } : {}),
      ...(signal !== undefined ? { signal } : {}),
      exclusions,
      trace,
      sessionID,
    })
    if (openrouterResult) {
      return {
        ...openrouterResult,
        tier: "openrouter",
        requiresMeteredAuthorization: true,
      }
    }
  }

  trace("v2 Auto no eligible candidate", { sessionID, exclusions })
  return
}

async function selectFallbackTier(input: {
  readonly ctx: Plugin.Context
  readonly options: ModelOptions
  readonly candidates: readonly FallbackCandidate[]
  readonly models: readonly HostModelEntry[]
  readonly isExcluded: ReturnType<typeof compileExclusions>
  readonly reference: Awaited<ReturnType<ReturnType<typeof createReferenceLoader>>>
  readonly speed: ReturnType<typeof createSpeedTracker>
  readonly health: ProviderHealth
  readonly requirements: TaskRequirements
  readonly incumbent?: ModelRef
  readonly visitedModels?: ReadonlySet<string>
  readonly exclusions: Array<{ readonly ref: string; readonly reason: string; readonly quotaStatus: "unknown" }>
  readonly trace: Trace
  readonly sessionID: string
}): Promise<{ readonly target: ModelRef; readonly explanation: RoutingExplanation } | undefined> {
  const { ctx, options, candidates, models, isExcluded, reference, speed, health, requirements, incumbent, visitedModels, exclusions, trace, sessionID } = input
  const { entries } = filterCatalogEntries(candidates.map((c) => c.ref), models, isExcluded, trace, sessionID)
  const healthy: CatalogEntry[] = []
  const checkedConnections = new Map<string, boolean>()

  for (const entry of entries) {
    const { providerID, id } = entry.candidateRef
    const baseRef = `${providerID}/${id}`
    if (visitedModels?.has(baseRef)) {
      exclusions.push({ ref: entry.ref, reason: "already failed during this turn", quotaStatus: "unknown" })
      continue
    }
    const cooldown = health.isTargetCoolingDown({ providerID, id, poolID: providerID })
    if (cooldown.coolingDown) {
      exclusions.push({ ref: entry.ref, reason: `${cooldown.scope} cooldown (${cooldown.reason ?? "recent failure"})`, quotaStatus: "unknown" })
      continue
    }
    if (providerID === "openrouter") {
      if (!checkedConnections.has(providerID)) {
        checkedConnections.set(providerID, await hasUsableProviderConnection(ctx, providerID))
      }
      if (!checkedConnections.get(providerID)) {
        exclusions.push({ ref: entry.ref, reason: "openrouter has no active connection", quotaStatus: "unknown" })
        continue
      }
    }
    healthy.push(entry)
  }

  if (healthy.length === 0) return
  const { wireModelIDs } = metadataMaps(healthy)
  const resolveProfile = profileResolver({ reference, speed, now: Date.now, overrides: options.profiles, wireModelIDs })
  const routable: RoutableModel[] = healthy.map((entry) => ({
    key: entry.key,
    ref: entry.ref,
    catalog: entry.catalog,
    route: {
      id: `fallback:free:${entry.candidateRef.providerID}`,
      label: `Free (${entry.candidateRef.providerID})`,
      poolID: `fallback:free:${entry.candidateRef.providerID}`,
      providerIDs: [entry.candidateRef.providerID],
      usageEntryIDs: [],
      connection: { requireOAuth: false },
    },
    profile: resolveProfile(entry.catalog),
  }))

  const decision = selectWithFloorRelaxation(requirements, routable, EMPTY_LEDGER, {
    safetyMargin: options.safetyMargin,
    thresholds: options.thresholds,
    strictQuota: false,
    ...(incumbent ? { incumbent } : {}),
    stickiness: options.stickiness,
    scoring: options.scoring,
  })
  const explanation = augmentExclusions(buildRoutingExplanation(decision, requirements), exclusions)
  if (!decision.selected) return
  return {
    target: {
      providerID: decision.selected.catalog.providerID,
      id: decision.selected.catalog.modelID,
      ...(decision.variant ? { variant: decision.variant } : {}),
    },
    explanation,
  }
}

async function selectOpenRouterTier(input: {
  readonly ctx: Plugin.Context
  readonly options: ModelOptions
  readonly candidates: readonly FallbackCandidate[]
  readonly models: readonly HostModelEntry[]
  readonly isExcluded: ReturnType<typeof compileExclusions>
  readonly reference: Awaited<ReturnType<ReturnType<typeof createReferenceLoader>>>
  readonly speed: ReturnType<typeof createSpeedTracker>
  readonly health: ProviderHealth
  readonly spending: SpendingController
  readonly quotaDocument: unknown
  readonly requirements: TaskRequirements
  readonly incumbent?: ModelRef
  readonly visitedModels?: ReadonlySet<string>
  readonly dryRun?: boolean
  readonly signal?: AbortSignal
  readonly exclusions: Array<{ readonly ref: string; readonly reason: string; readonly quotaStatus: "unknown" }>
  readonly trace: Trace
  readonly sessionID: string
}): Promise<{ readonly target: ModelRef; readonly explanation: RoutingExplanation; readonly reservationID?: string } | undefined> {
  const { ctx, options, candidates, models, isExcluded, reference, speed, health, spending, quotaDocument, requirements, incumbent, visitedModels, dryRun, signal, exclusions, trace, sessionID } = input
  if (!(await hasUsableProviderConnection(ctx, "openrouter"))) {
    exclusions.push({ ref: "openrouter/*", reason: "openrouter has no active connection", quotaStatus: "unknown" })
    return
  }

  const autoSet = new Set(candidates.filter((c) => c.isOpenRouterAuto).map((c) => formatModelRef(c.ref)))
  const { entries } = filterCatalogEntries(candidates.map((c) => c.ref), models, isExcluded, trace, sessionID)
  const healthy = entries.filter((entry) => {
    const baseRef = `${entry.candidateRef.providerID}/${entry.candidateRef.id}`
    if (visitedModels?.has(baseRef)) {
      exclusions.push({ ref: entry.ref, reason: "already failed during this turn", quotaStatus: "unknown" })
      return false
    }
    const cooldown = health.isTargetCoolingDown({ providerID: entry.candidateRef.providerID, id: entry.candidateRef.id, poolID: "openrouter" })
    if (cooldown.coolingDown) {
      exclusions.push({ ref: entry.ref, reason: `${cooldown.scope} cooldown (${cooldown.reason ?? "recent failure"})`, quotaStatus: "unknown" })
      return false
    }
    return true
  })

  if (healthy.length === 0) return
  const { wireModelIDs } = metadataMaps(healthy)
  const resolveProfile = profileResolver({ reference, speed, now: Date.now, overrides: options.profiles, wireModelIDs })
  const remaining = new Set(healthy.map((entry) => entry.key))

  while (remaining.size > 0) {
    const currentEntries = healthy.filter((entry) => remaining.has(entry.key))
    const routable: RoutableModel[] = currentEntries.map((entry) => ({
      key: entry.key,
      ref: entry.ref,
      catalog: entry.catalog,
      route: {
        id: "openrouter",
        label: "OpenRouter (Metered)",
        poolID: "openrouter",
        providerIDs: ["openrouter"],
        usageEntryIDs: [],
        connection: { requireOAuth: false },
      },
      profile: resolveProfile(entry.catalog),
    }))

    const decision = selectWithFloorRelaxation(requirements, routable, EMPTY_LEDGER, {
      safetyMargin: options.safetyMargin,
      thresholds: options.thresholds,
      strictQuota: false,
      ...(incumbent ? { incumbent } : {}),
      stickiness: options.stickiness,
      scoring: options.scoring,
    })
    if (!decision.selected) return

    const chosen = decision.selected
    const costInfo = estimateFallbackRequestCostUsd(
      chosen.catalog,
      chosen.profile,
      requirements,
      options.spending,
      autoSet.has(chosen.ref),
    )

    const target: ModelRef = {
      providerID: chosen.catalog.providerID,
      id: chosen.catalog.modelID,
      ...(decision.variant ? { variant: decision.variant } : {}),
    }

    if (dryRun) {
      const explanation = augmentExclusions(buildRoutingExplanation(decision, requirements), exclusions)
      return { target, explanation }
    }

    const check = await spending.checkAndReserve({
      sessionID,
      ref: chosen.ref,
      estimatedRequestUsd: costInfo.estimatedUsd,
      pricingComplete: costInfo.pricingComplete,
      rawExport: quotaDocument,
    })

    if (!check.allowed || !check.reservationID) {
      exclusions.push({ ref: chosen.ref, reason: `spending control blocked: ${check.reason}`, quotaStatus: "unknown" })
      trace("v2 Auto spending blocked candidate", { sessionID, model: chosen.ref, check })
      remaining.delete(chosen.key)
      continue
    }

    // Mandatory single-request user authorization for any potentially billable provider.
    if (isPotentiallyBillable({ verifiedSubscription: false, verifiedFree: false })) {
      const auth = await requestMeteredAuthorization(ctx, {
        sessionID,
        target,
        spending: check,
        fallbackReason: "subscription quota and free fallbacks are unavailable or exhausted",
        ...(signal !== undefined ? { signal } : {}),
      })
      if (!auth.authorized) {
        await spending.release(check.reservationID)
        exclusions.push({ ref: chosen.ref, reason: auth.reason, quotaStatus: "unknown" })
        trace("v2 Auto metered authorization denied", { sessionID, model: chosen.ref, reason: auth.reason })
        // Stop automatic routing rather than attempting unapproved paid inference.
        return
      }
    }

    const explanation = augmentExclusions(buildRoutingExplanation(decision, requirements), exclusions)
    return {
      target,
      explanation,
      reservationID: check.reservationID,
    }
  }
  return
}

async function hasUsableProviderConnection(ctx: Plugin.Context, providerID: string): Promise<boolean> {
  const connection = await ctx.integration.connection.active(providerID).catch(() => undefined)
  if (!connection || typeof connection !== "object") return false
  const record = connection as { type?: unknown; status?: unknown }
  return (record.type === "credential" || record.type === "env") && !record.status
}

function filterCatalogEntries(
  expandedRefs: readonly ModelRef[],
  models: readonly HostModelEntry[],
  isExcluded: ReturnType<typeof compileExclusions>,
  trace: Trace,
  sessionID: string,
): {
  readonly entries: CatalogEntry[]
  readonly exclusions: Array<{ readonly ref: string; readonly reason: string; readonly quotaStatus: "unknown" }>
} {
  const exclusions: Array<{ readonly ref: string; readonly reason: string; readonly quotaStatus: "unknown" }> = []
  const entries: CatalogEntry[] = []
  const seenKeys = new Set<string>()

  for (const candidate of expandedRefs) {
    const { providerID, id, variant } = candidate
    const formatted = formatModelRef(candidate)
    if (seenKeys.has(formatted)) continue
    seenKeys.add(formatted)

    if (isExcluded(providerID, id)) {
      exclusions.push({ ref: formatted, reason: "excluded by configuration", quotaStatus: "unknown" })
      trace("v2 Auto candidate skipped", { sessionID, model: formatted, reason: "excluded by configuration" })
      continue
    }

    const hostModel = models.find((entry) => entry.providerID === providerID && entry.id === id)
    if (!hostModel?.enabled || (hostModel.type && hostModel.type !== "chat") || hostModel.status === "deprecated") {
      exclusions.push({ ref: formatted, reason: "not enabled in the chat model catalog", quotaStatus: "unknown" })
      trace("v2 Auto candidate skipped", { sessionID, model: formatted, reason: "not enabled in the chat model catalog" })
      continue
    }

    const variants = hostModel.variants ?? []
    if (variant && !variants.some((entry) => entry.id === variant)) {
      exclusions.push({ ref: formatted, reason: "configured reasoning variant is unavailable", quotaStatus: "unknown" })
      trace("v2 Auto candidate skipped", { sessionID, model: formatted, reason: "configured reasoning variant is unavailable" })
      continue
    }

    if (providerID === ACP_PROVIDER_ID && hostModel.package !== ACP_PACKAGE) {
      exclusions.push({ ref: formatted, reason: "not registered by the official Antigravity ACP bridge", quotaStatus: "unknown" })
      trace("v2 Auto candidate skipped", { sessionID, model: formatted, reason: "not registered by the official Antigravity ACP bridge" })
      continue
    }

    const mapped = toLiveCatalogModel(hostModel, variant)
    if (!mapped) {
      exclusions.push({ ref: formatted, reason: "invalid context limit in host catalog", quotaStatus: "unknown" })
      trace("v2 Auto candidate skipped", { sessionID, model: formatted, reason: "invalid context limit in host catalog" })
      continue
    }

    const baseRef = `${providerID}/${id}`
    const uniqueRef = variant && expandedRefs.some((other) => other !== candidate && other.providerID === providerID && other.id === id)
      ? formatted
      : baseRef

    entries.push({
      key: formatted,
      ref: uniqueRef,
      candidateRef: { providerID, id },
      catalog: mapped,
      ...(hostModel.modelID && hostModel.modelID !== id ? { wireModelID: hostModel.modelID } : {}),
      ...(variant ? { pinnedVariant: variant } : {}),
    })
  }
  return { entries, exclusions }
}

function metadataMaps(entries: readonly CatalogEntry[]): {
  readonly wireModelIDs: Record<string, string>
  readonly pinnedVariants: Record<string, string>
} {
  const wireModelIDs: Record<string, string> = {}
  const pinnedVariants: Record<string, string> = {}
  for (const entry of entries) {
    if (entry.wireModelID) wireModelIDs[`${entry.catalog.providerID}/${entry.catalog.modelID}`] = entry.wireModelID
    if (entry.pinnedVariant) pinnedVariants[entry.key] = entry.pinnedVariant
  }
  return { wireModelIDs, pinnedVariants }
}

function selectWithFloorRelaxation(
  requirements: TaskRequirements,
  models: readonly RoutableModel[],
  ledger: QuotaLedger,
  overrides: SelectOptionOverrides,
): RoutingDecision {
  const initial = selectModel({ requirements, models, ledger }, overrides)
  if (initial.selected) return initial

  const startRank = TIER_ORDER.indexOf(requirements.tier)
  for (let rank = startRank - 1; rank >= 0; rank -= 1) {
    const relaxedTier = TIER_ORDER[rank] as CapabilityTier | undefined
    if (!relaxedTier) continue
    const relaxedReq: TaskRequirements = {
      ...requirements,
      tier: relaxedTier,
      needsReasoning: relaxedTier !== "economy" && requirements.needsReasoning,
    }
    const retried = selectModel({ requirements: relaxedReq, models, ledger }, overrides)
    if (retried.selected) {
      return { ...retried, relaxedFrom: requirements.tier }
    }
  }
  return initial
}

function augmentExclusions(
  explanation: RoutingExplanation,
  catalogExclusions: readonly { readonly ref: string; readonly reason: string; readonly quotaStatus: "unknown" }[],
): RoutingExplanation {
  if (catalogExclusions.length === 0) return explanation
  return {
    ...explanation,
    exclusions: [...explanation.exclusions, ...catalogExclusions],
  }
}

function expandCandidateRefs(
  parsed: readonly ParsedCandidate[],
  discover: boolean,
  models: readonly HostModelEntry[],
  supportedProviders: ReadonlySet<string>,
): ModelRef[] {
  const result: ModelRef[] = []
  const seen = new Set<string>()
  const addRef = (ref: ModelRef) => {
    const formatted = formatModelRef(ref)
    if (seen.has(formatted)) return
    seen.add(formatted)
    result.push(ref)
  }

  for (const item of parsed) {
    if (item.kind === "ref") {
      addRef(item.ref)
      continue
    }
    for (const model of models) {
      if (model.providerID === VIRTUAL_PROVIDER_ID) continue
      if (item.providerID !== undefined && model.providerID !== item.providerID) continue
      if (item.providerID === undefined && !supportedProviders.has(model.providerID)) continue
      addRef({ providerID: model.providerID, id: model.id })
    }
  }

  if (discover) {
    for (const model of models) {
      if (model.providerID === VIRTUAL_PROVIDER_ID) continue
      if (!supportedProviders.has(model.providerID)) continue
      addRef({ providerID: model.providerID, id: model.id })
    }
  }
  return result
}

function toLiveCatalogModel(entry: HostModelEntry, pinnedVariant?: string): CatalogModel | undefined {
  const record = entry as unknown as Record<string, unknown>
  const limit = asRecord(record.limit)
  const rawContext = typeof limit?.context === "number" && Number.isFinite(limit.context) ? limit.context : undefined
  if (rawContext !== undefined && rawContext <= 0) return undefined
  const context = rawContext ?? DEFAULT_CONTEXT_LIMIT
  const rawOutput = typeof limit?.output === "number" && Number.isFinite(limit.output) && limit.output > 0 ? limit.output : DEFAULT_OUTPUT_LIMIT

  const capabilities = asRecord(record.capabilities)
  const tools = typeof capabilities?.tools === "boolean" ? capabilities.tools : true
  const inputModalities = Array.isArray(capabilities?.input)
    ? capabilities.input.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : ["text"]

  const rawVariants = Array.isArray(record.variants) ? record.variants : []
  const variantIDs: string[] = []
  const variantSettings: Record<string, Readonly<Record<string, unknown>>> = {}
  for (const item of rawVariants) {
    const v = asRecord(item)
    const id = typeof v?.id === "string" ? v.id.trim() : ""
    if (!id || Object.hasOwn(variantSettings, id)) continue
    variantIDs.push(id)
    variantSettings[id] = asRecord(v?.settings) ?? {}
  }

  const rawCost = Array.isArray(record.cost) ? asRecord(record.cost[0]) : undefined
  const cache = asRecord(rawCost?.cache)
  const costPerMTok = {
    input: positiveNumber(rawCost?.input),
    output: positiveNumber(rawCost?.output),
    cacheRead: positiveNumber(cache?.read),
    cacheWrite: positiveNumber(cache?.write),
  }

  const time = asRecord(record.time)
  const rawReleased = typeof time?.released === "number" && Number.isFinite(time.released) && time.released > 0
    ? (time.released < EPOCH_MS_THRESHOLD ? time.released * 1000 : time.released)
    : undefined

  return {
    providerID: entry.providerID,
    modelID: entry.id,
    name: typeof record.name === "string" && record.name.trim() ? record.name.trim() : entry.id,
    context,
    output: rawOutput,
    inputModalities,
    tools,
    variantIDs: pinnedVariant ? (variantIDs.includes(pinnedVariant) ? [pinnedVariant] : []) : variantIDs,
    variantSettings,
    costPerMTok,
    ...(typeof record.family === "string" && record.family.trim() ? { family: record.family.trim() } : {}),
    ...(rawReleased !== undefined ? { releasedAt: rawReleased } : {}),
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function positiveNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

function traceQuotaDecision(trace: Trace, sessionID: string, model: ModelRef, quota: ModelQuotaSnapshot): void {
  trace("v2 Auto quota decision", {
    sessionID,
    model: formatModelRef(model),
    provider: quota.exportProviderID,
    status: quota.status,
    reason: quota.reason,
    remainingPercent: quota.remainingPercent,
    reservePercent: quota.reservePercent,
    windows: quota.windows.map((window) => ({ id: window.id, remainingPercent: window.remainingPercent, resetsAt: window.resetsAt })),
  })
}

async function registerAutoModel(ctx: Plugin.Context): Promise<void> {
  const providerID = Provider.ID.make(VIRTUAL_PROVIDER_ID)
  await ctx.provider.transform((editor) => {
    if (editor.get(providerID)) return
    editor.add({
      info: {
        ...Provider.Info.empty(providerID),
        name: "Model Router",
        activation: "enabled",
        // A local SDK marker with no driver or endpoint. If a request
        // bypasses prompt admission, this model cannot dispatch inference.
        package: "aisdk:opencode-classifier-auto",
      },
      models: [{ ...Model.Info.default(providerID, Model.ID.make(VIRTUAL_MODEL_ID)), name: "Auto" }],
    })
  })
}

function normalizeRef(model: ModelRef): ModelRef {
  return model.variant && model.variant !== "default"
    ? { providerID: model.providerID, id: model.id, variant: model.variant }
    : { providerID: model.providerID, id: model.id }
}

function stateKey(sessionID: string): string {
  return `routing.auto.v1/${sessionID}`
}

function readRoute(value: unknown): PersistedRouteState | undefined {
  if (!value || typeof value !== "object" || !("model" in value) || !("selectedAt" in value)) return
  if (typeof value.selectedAt !== "number" || !Number.isFinite(value.selectedAt)) return
  const model = value.model
  if (!model || typeof model !== "object" || !("providerID" in model) || !("id" in model)) return
  if (typeof model.providerID !== "string" || typeof model.id !== "string" || !model.id) return
  if (model.providerID === VIRTUAL_PROVIDER_ID) return
  const variant = "variant" in model ? model.variant : undefined
  if (variant !== undefined && typeof variant !== "string") return
  const lastDecision = "lastDecision" in value && value.lastDecision && typeof value.lastDecision === "object"
    ? (value.lastDecision as RoutingExplanation)
    : undefined
  return {
    model: normalizeRef({ providerID: model.providerID, id: model.id, ...(variant === undefined ? {} : { variant }) }),
    selectedAt: value.selectedAt,
    ...(lastDecision ? { lastDecision } : {}),
  }
}

async function collectAutoStatus(input: {
  readonly ctx: Plugin.Context
  readonly sessionID: string
  readonly options: ModelOptions
  readonly parsedCandidates: readonly ParsedCandidate[]
  readonly supportedProviders: ReadonlySet<string>
  readonly isExcluded: ReturnType<typeof compileExclusions>
  readonly health: ProviderHealth
  readonly spending: SpendingController
}): Promise<AutoStatusSnapshot> {
  const { ctx, sessionID, options, parsedCandidates, supportedProviders, isExcluded, health, spending } = input
  const session = await ctx.session.get({ sessionID })
  const persisted = await ctx.storage.get(stateKey(sessionID)).then(readRoute, () => undefined)
  const currentModel = session.model ? normalizeRef(session.model) : null
  const mode = determineAutoMode({
    session: {
      ...(session.parentID !== undefined ? { parentID: session.parentID } : {}),
      ...(currentModel ? { model: currentModel } : {}),
    },
    ...(persisted?.model ? { persistedModel: persisted.model } : {}),
  })

  const quotaOptions = quotaOptionsOf(options)
  let quotaDocument: unknown
  let exportError: string | undefined
  if (options.quota.enabled) {
    try {
      quotaDocument = await readQuotaExport(quotaOptions.path)
    } catch (error) {
      exportError = error instanceof Error ? error.message : String(error)
    }
  } else {
    exportError = "disabled"
  }

  let models: readonly HostModelEntry[] = []
  try {
    ;({ data: models } = await ctx.model.list())
  } catch {
    models = []
  }

  const refs = expandCandidateRefs(parsedCandidates, options.discover, models, supportedProviders)
  const ledger = quotaDocument !== undefined
    ? createExportQuotaLedger(quotaDocument, refs.map((r) => ({ providerID: r.providerID, id: r.id })), quotaOptions)
    : undefined

  const candidates = refs
    .filter((ref) => !isExcluded(ref.providerID, ref.id))
    .map((ref) => {
      const baseRef = { providerID: ref.providerID, id: ref.id }
      const inCatalog = models.some((m) => m.providerID === ref.providerID && m.id === ref.id && m.enabled !== false && m.status !== "deprecated")
      const snapshot = ledger?.snapshotFor(baseRef)
      const poolID = ledger?.poolIDFor(baseRef)
      const cooldown = health.isTargetCoolingDown({
        providerID: ref.providerID,
        id: ref.id,
        ...(poolID ? { poolID } : {}),
      })
      return summarizeQuotaSnapshot(formatModelRef(ref), inCatalog, snapshot, cooldown)
    })

  return {
    sessionID,
    mode,
    currentModel,
    autoOwnedModel: persisted?.model ?? null,
    discover: options.discover,
    classifier: options.classifier,
    quota: {
      enabled: options.quota.enabled,
      exportAvailable: quotaDocument !== undefined,
      ...(exportError ? { exportError } : {}),
      maxAgeSeconds: options.quota.maxAgeSeconds,
    },
    candidates,
    cooldowns: health.snapshot(),
    fallback: {
      freeEnabled: options.fallback.free.enabled,
      openrouterEnabled: options.fallback.openrouter.enabled,
      allowAutoRouter: options.fallback.openrouter.allowAutoRouter,
      meteredRequiresConfirmation: true,
    },
    spending: await readSpendingSummary(spending, options.spending),
    lastDecision: persisted?.lastDecision ?? null,
  }
}
