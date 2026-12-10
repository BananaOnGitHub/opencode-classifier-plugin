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
import { createExportQuotaLedger, readQuotaExport } from "./quota/opencode-export.ts"
import type { ModelQuotaSnapshot, QuotaExportOptions } from "./quota/opencode-export.ts"
import { TIER_ORDER, type CapabilityTier, type CatalogModel, type RoutableModel, type RoutingDecision, type TaskRequirements } from "./routing/contracts.ts"
import { compileExclusions } from "./routing/exclude.ts"
import { classifyTaskLocally, type LocalPromptAttachment } from "./routing/local-classifier.ts"
import { profileResolver } from "./routing/profile-source.ts"
import { createReferenceLoader } from "./routing/reference.ts"
import { buildRoutingExplanation, selectModel, type RoutingExplanation, type SelectOptionOverrides } from "./routing/select.ts"
import { createSpeedTracker } from "./routing/speed.ts"
import type { Trace } from "./trace.ts"
import type { ModelRef, ResolvedOptions } from "./types.ts"
import { createStepSpeedObserver, SPEED_STORAGE_KEY } from "./v2-speed.ts"

const AUTO_MODEL = { providerID: VIRTUAL_PROVIDER_ID, id: VIRTUAL_MODEL_ID }
const ACP_PROVIDER_ID = "antigravity-acp"
const ACP_PACKAGE = "aisdk:antigravity-acp"
const DEFAULT_SUPPORTED_PROVIDERS = new Set(["openai", ACP_PROVIDER_ID, "github-copilot"])
const DISALLOWED_PROVIDERS = new Set(["openrouter", VIRTUAL_PROVIDER_ID])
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

export async function setupAutoRouting(
  ctx: Plugin.Context,
  options: ModelOptions,
  trace: Trace,
  fullOptions: ResolvedOptions = resolveOptions(ctx.options, "v2"),
): Promise<(() => void) | undefined> {
  if (!options.enabled || (options.candidates.length === 0 && !options.discover)) return
  const supportedProviders = resolveSupportedProviders(options)
  const parsedCandidates = options.candidates.map((value) => parseCandidateEntry(value, supportedProviders))
  const isExcluded = compileExclusions(options.exclude)
  const loadReference = createReferenceLoader(options.referenceCatalog)
  const speed = createSpeedTracker(await ctx.storage.get(SPEED_STORAGE_KEY).catch(() => undefined))
  const observeSpeed = createStepSpeedObserver(speed, () => {
    void ctx.storage.set(SPEED_STORAGE_KEY, speed.state()).catch(() => undefined)
  })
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
        await ctx.storage.remove(stateKey(sessionID))
      }),
    })
  })

  await ctx.session.hook("prompt", (promptEvent) => inSession(promptEvent.sessionID, async () => {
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
        await ctx.storage.remove(key)
        return
      }
    }

    const incumbent = explicitlyAuto ? undefined : selected
    const requirements = await classifyPrompt(ctx, sessionID, session, promptEvent, options, fullOptions, trace)
    const selection = await selectTarget({
      ctx,
      options,
      fullOptions,
      parsedCandidates,
      supportedProviders,
      isExcluded,
      loadReference,
      speed,
      requirements,
      ...(incumbent ? { incumbent } : {}),
      trace,
      sessionID,
    })

    const latest = await ctx.session.get({ sessionID })
    if (controller.signal.aborted || !latest.model || !sameModelRef(selected, normalizeRef(latest.model))) return
    if (!selection?.target) {
      throw new Error("Auto has no eligible model. Check provider sign-ins and the OpenCode Quota export (v3, enabled, and fresh), or select a model manually.")
    }

    const { target, explanation } = selection
    trace("v2 Auto decision", explanation as unknown as Record<string, unknown>)

    if (sameModelRef(target, selected)) {
      if (lastRouted) {
        await ctx.storage.set(key, {
          model: lastRouted.model,
          selectedAt: lastRouted.selectedAt,
          lastDecision: explanation,
        } as unknown as Parameters<typeof ctx.storage.set>[1])
      }
      return
    }

    await ctx.session.switchModel({ sessionID, model: target })
    const applied = await ctx.session.get({ sessionID })
    if (!applied.model || !sameModelRef(normalizeRef(applied.model), target)) return
    await ctx.storage.set(key, {
      model: { ...target },
      selectedAt: applied.time.updated,
      lastDecision: explanation,
    } as unknown as Parameters<typeof ctx.storage.set>[1])
    trace("v2 Auto switched", { sessionID, model: formatModelRef(target), summary: explanation.summary })
  }))

  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({
        types: ["session.model.selected", "session.deleted", "session.step.started", "session.step.ended"],
        signal: controller.signal,
      })) {
        if (controller.signal.aborted) break
        if (event.type === "session.step.started" || event.type === "session.step.ended") {
          observeSpeed(event)
          continue
        }
        const sessionID = event.data.sessionID
        try {
          await inSession(sessionID, async () => {
            const key = stateKey(sessionID)
            const route = readRoute(await ctx.storage.get(key))
            if (!route) return
            if (event.type === "session.deleted" || (
              event.created >= route.selectedAt &&
              event.data.previous && sameModelRef(normalizeRef(event.data.previous), route.model) &&
              !sameModelRef(normalizeRef(event.data.model), route.model)
            )) {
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

/** Serialize prompt admission, opt-out, and cleanup for the same session. */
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
    if (normalizedRuntime && !DISALLOWED_PROVIDERS.has(normalizedRuntime) && !DISALLOWED_PROVIDERS.has(normalizedTarget)) {
      providers.add(normalizedRuntime)
    }
  }
  for (const [alias, target] of Object.entries(options.providerAliases)) {
    const normalizedAlias = alias.trim()
    const normalizedTarget = target.trim()
    if (normalizedAlias && !DISALLOWED_PROVIDERS.has(normalizedAlias) && providers.has(normalizedTarget)) {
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
    if (!providerID || DISALLOWED_PROVIDERS.has(providerID) || !supportedProviders.has(providerID)) {
      throw new Error(`Auto routing does not support ${providerID || trimmed}. Configure an OpenAI, Antigravity ACP, or GitHub Copilot model.`)
    }
    return { kind: "wildcard", providerID }
  }
  const ref = normalizeRef(parseModelRef(trimmed))
  if (DISALLOWED_PROVIDERS.has(ref.providerID) || !supportedProviders.has(ref.providerID)) {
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
  readonly fullOptions: ResolvedOptions
  readonly parsedCandidates: readonly ParsedCandidate[]
  readonly supportedProviders: ReadonlySet<string>
  readonly isExcluded: ReturnType<typeof compileExclusions>
  readonly loadReference: ReturnType<typeof createReferenceLoader>
  readonly speed: ReturnType<typeof createSpeedTracker>
  readonly requirements: TaskRequirements
  readonly incumbent?: ModelRef
  readonly trace: Trace
  readonly sessionID: string
}

async function selectTarget(
  input: SelectTargetInput,
): Promise<{ readonly target: ModelRef; readonly explanation: RoutingExplanation } | undefined> {
  const { ctx, options, parsedCandidates, supportedProviders, isExcluded, requirements, incumbent, trace, sessionID } = input
  if (!options.quota.enabled) {
    trace("v2 Auto candidates skipped", { sessionID, reason: "quota gating is disabled; unknown quota is not treated as unlimited" })
    return
  }

  const quotaOptions = quotaOptionsOf(options)
  let quotaDocument: unknown
  try {
    quotaDocument = await readQuotaExport(quotaOptions.path)
  } catch (error) {
    trace("v2 quota export unavailable", { sessionID, reason: error instanceof Error ? error.message : String(error) })
    return
  }

  let models: readonly HostModelEntry[]
  try {
    ;({ data: models } = await ctx.model.list())
  } catch (error) {
    trace("v2 model catalog unavailable", { sessionID, reason: error instanceof Error ? error.message : String(error) })
    return
  }

  const expandedRefs = expandCandidateRefs(parsedCandidates, options.discover, models, supportedProviders)
  const catalogExclusions: Array<{ readonly ref: string; readonly reason: string; readonly quotaStatus: "unknown" }> = []
  const catalogEntries: Array<{
    readonly key: string
    readonly ref: string
    readonly candidateRef: ModelRef
    readonly catalog: CatalogModel
    readonly wireModelID?: string
    readonly pinnedVariant?: string
  }> = []

  const seenKeys = new Set<string>()
  for (const candidate of expandedRefs) {
    const { providerID, id, variant } = candidate
    const formatted = formatModelRef(candidate)
    if (seenKeys.has(formatted)) continue
    seenKeys.add(formatted)

    if (isExcluded(providerID, id)) {
      catalogExclusions.push({ ref: formatted, reason: "excluded by configuration", quotaStatus: "unknown" })
      trace("v2 Auto candidate skipped", { sessionID, model: formatted, reason: "excluded by configuration" })
      continue
    }

    const hostModel = models.find((entry) => entry.providerID === providerID && entry.id === id)
    if (!hostModel?.enabled || (hostModel.type && hostModel.type !== "chat") || hostModel.status === "deprecated") {
      catalogExclusions.push({ ref: formatted, reason: "not enabled in the chat model catalog", quotaStatus: "unknown" })
      trace("v2 Auto candidate skipped", { sessionID, model: formatted, reason: "not enabled in the chat model catalog" })
      continue
    }

    const variants = hostModel.variants ?? []
    if (variant && !variants.some((entry) => entry.id === variant)) {
      catalogExclusions.push({ ref: formatted, reason: "configured reasoning variant is unavailable", quotaStatus: "unknown" })
      trace("v2 Auto candidate skipped", { sessionID, model: formatted, reason: "configured reasoning variant is unavailable" })
      continue
    }

    if (providerID === ACP_PROVIDER_ID && hostModel.package !== ACP_PACKAGE) {
      catalogExclusions.push({ ref: formatted, reason: "not registered by the official Antigravity ACP bridge", quotaStatus: "unknown" })
      trace("v2 Auto candidate skipped", { sessionID, model: formatted, reason: "not registered by the official Antigravity ACP bridge" })
      continue
    }

    const mapped = toLiveCatalogModel(hostModel, variant)
    if (!mapped) {
      catalogExclusions.push({ ref: formatted, reason: "invalid context limit in host catalog", quotaStatus: "unknown" })
      trace("v2 Auto candidate skipped", { sessionID, model: formatted, reason: "invalid context limit in host catalog" })
      continue
    }

    const baseRef = `${providerID}/${id}`
    const uniqueRef = variant && expandedRefs.some((other) => other !== candidate && other.providerID === providerID && other.id === id)
      ? formatted
      : baseRef

    catalogEntries.push({
      key: formatted,
      ref: uniqueRef,
      candidateRef: { providerID, id },
      catalog: mapped,
      ...(hostModel.modelID && hostModel.modelID !== id ? { wireModelID: hostModel.modelID } : {}),
      ...(variant ? { pinnedVariant: variant } : {}),
    })
  }

  if (catalogEntries.length === 0) return

  const ledger = createExportQuotaLedger(
    quotaDocument,
    catalogEntries.map((entry) => entry.candidateRef),
    quotaOptions,
  )

  const quotaSnapshots: Record<string, ModelQuotaSnapshot> = {}
  const quotaSafeEntries: typeof catalogEntries = []
  const quotaFailedEntries: typeof catalogEntries = []
  for (const entry of catalogEntries) {
    const snapshot = ledger.snapshotFor(entry.candidateRef)
    quotaSnapshots[entry.candidateRef.providerID + "/" + entry.candidateRef.id] = snapshot
    traceQuotaDecision(trace, sessionID, entry.candidateRef, snapshot)
    if (snapshot.status === "available" || snapshot.status === "unrestricted") {
      quotaSafeEntries.push(entry)
    } else {
      quotaFailedEntries.push(entry)
    }
  }

  const checkedConnections = new Map<string, boolean>()
  const connectedEntries: typeof catalogEntries = []
  for (const entry of quotaSafeEntries) {
    const { providerID } = entry.candidateRef
    if (providerID !== ACP_PROVIDER_ID) {
      if (!checkedConnections.has(providerID)) {
        const connection = await ctx.integration.connection.active(providerID).catch(() => undefined)
        checkedConnections.set(providerID, connection?.type === "credential" && connection.method === "oauth" && !connection.status)
      }
      if (!checkedConnections.get(providerID)) {
        catalogExclusions.push({ ref: entry.ref, reason: "provider has no active OAuth connection", quotaStatus: "unknown" })
        trace("v2 Auto candidate skipped", { sessionID, model: entry.ref, reason: "provider has no active OAuth connection" })
        continue
      }
    }
    connectedEntries.push(entry)
  }

  const wireModelIDs: Record<string, string> = {}
  const pinnedVariants: Record<string, string> = {}
  for (const entry of connectedEntries) {
    if (entry.wireModelID) wireModelIDs[`${entry.catalog.providerID}/${entry.catalog.modelID}`] = entry.wireModelID
    if (entry.pinnedVariant) pinnedVariants[entry.key] = entry.pinnedVariant
  }

  const reference = await input.loadReference().catch(() => ({ byModel: new Map(), byFamily: new Map() }))
  const resolveProfile = profileResolver({
    reference,
    speed: input.speed,
    now: Date.now,
    overrides: options.profiles,
    wireModelIDs,
  })

  const buildRoutable = (entries: typeof catalogEntries): RoutableModel[] =>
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

  // Include quota-rejected entries in selectModel so they appear in structured exclusions.
  const allCandidates = [...buildRoutable(connectedEntries), ...buildRoutable(quotaFailedEntries)]
  if (allCandidates.length === 0) return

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
  const explanation = augmentExclusions(buildRoutingExplanation(decision, requirements), catalogExclusions)
  if (!decision.selected) {
    trace("v2 Auto no eligible candidate", { sessionID, explanation })
    return
  }

  return {
    target: {
      providerID: decision.selected.catalog.providerID,
      id: decision.selected.catalog.modelID,
      ...(decision.variant ? { variant: decision.variant } : {}),
    },
    explanation,
  }
}

function selectWithFloorRelaxation(
  requirements: TaskRequirements,
  models: readonly RoutableModel[],
  ledger: ReturnType<typeof createExportQuotaLedger>,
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
  if (DISALLOWED_PROVIDERS.has(model.providerID)) return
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
