import { Model, Provider, type Plugin } from "@opencode/plugin"
import {
  VIRTUAL_MODEL_ID,
  VIRTUAL_PROVIDER_ID,
  formatModelRef,
  parseModelRef,
  sameModelRef,
} from "./config.ts"
import { quotaForModel, readQuotaExport } from "./quota/opencode-export.ts"
import type { ModelQuotaSnapshot, QuotaExportOptions } from "./quota/opencode-export.ts"
import { compileExclusions } from "./routing/exclude.ts"
import type { Trace } from "./trace.ts"
import type { ModelRef, ResolvedOptions } from "./types.ts"

const AUTO_MODEL = { providerID: VIRTUAL_PROVIDER_ID, id: VIRTUAL_MODEL_ID }
const ACP_PROVIDER_ID = "antigravity-acp"
const ACP_PACKAGE = "aisdk:antigravity-acp"
const SUPPORTED_PROVIDERS = new Set(["openai", ACP_PROVIDER_ID, "github-copilot"])
// OpenCode scopes storage by plugin ID, shared by its location instances.
const pendingSessionOperations = new Map<string, Promise<void>>()

type ModelOptions = ResolvedOptions["routing"]["models"]

export async function setupAutoRouting(
  ctx: Plugin.Context,
  options: ModelOptions,
  trace: Trace,
): Promise<(() => void) | undefined> {
  if (!options.enabled || options.candidates.length === 0) return
  const candidates = options.candidates.map((value) => {
    const ref = normalizeRef(parseModelRef(value))
    if (!SUPPORTED_PROVIDERS.has(ref.providerID)) {
      throw new Error(`Auto routing does not support ${ref.providerID}. Configure an OpenAI, Antigravity ACP, or GitHub Copilot model.`)
    }
    return ref
  })
  const isExcluded = compileExclusions(options.exclude)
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

  await ctx.session.hook("prompt", ({ sessionID }) => inSession(sessionID, async () => {
    if (controller.signal.aborted) return
    const session = await ctx.session.get({ sessionID })
    if (session.parentID || !session.model) return

    const selected = normalizeRef(session.model)
    const key = stateKey(sessionID)
    const explicitlyAuto = sameModelRef(selected, AUTO_MODEL)
    if (!explicitlyAuto) {
      const lastRouted = await ctx.storage.get(key).then(readRoute, () => {
        trace("v2 Auto state unreadable", { sessionID })
        return undefined
      })
      if (!lastRouted) return
      if (!sameModelRef(selected, lastRouted.model)) {
        await ctx.storage.remove(key)
        return
      }
    }

    // Reuse the incumbent if it is still eligible; otherwise use list order.
    const incumbent = candidates.find((candidate) => sameModelRef(candidate, selected))
    const ordered = incumbent ? [incumbent, ...candidates.filter((candidate) => candidate !== incumbent)] : candidates
    const quotaOptions = quotaOptionsOf(options)
    const target = await selectTarget(ctx, ordered, isExcluded, quotaOptions, options.quota.enabled, trace, sessionID)
    const latest = await ctx.session.get({ sessionID })
    if (controller.signal.aborted || !latest.model || !sameModelRef(selected, normalizeRef(latest.model))) return
    if (!target) {
      throw new Error("Auto has no eligible model. Check provider sign-ins and the OpenCode Quota export (v3, enabled, and fresh), or select a model manually.")
    }
    if (sameModelRef(target, selected)) return

    await ctx.session.switchModel({ sessionID, model: target })
    const applied = await ctx.session.get({ sessionID })
    if (!applied.model || !sameModelRef(normalizeRef(applied.model), target)) return
    await ctx.storage.set(key, { model: { ...target }, selectedAt: applied.time.updated })
    trace("v2 Auto switched", { sessionID, model: formatModelRef(target) })
  }))

  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({
        types: ["session.model.selected", "session.deleted"],
        signal: controller.signal,
      })) {
        if (controller.signal.aborted) break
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

async function selectTarget(
  ctx: Plugin.Context,
  candidates: readonly ModelRef[],
  isExcluded: ReturnType<typeof compileExclusions>,
  quotaOptions: QuotaExportOptions,
  quotaEnabled: boolean,
  trace: Trace,
  sessionID: string,
): Promise<ModelRef | undefined> {
  if (!quotaEnabled) {
    trace("v2 Auto candidates skipped", { sessionID, reason: "quota gating is disabled; unknown quota is not treated as unlimited" })
    return
  }

  let quotaDocument: unknown
  try {
    quotaDocument = await readQuotaExport(quotaOptions.path)
  } catch (error) {
    trace("v2 quota export unavailable", { sessionID, reason: error instanceof Error ? error.message : String(error) })
    return
  }

  let models: Awaited<ReturnType<Plugin.Context["model"]["list"]>>["data"]
  try {
    ;({ data: models } = await ctx.model.list())
  } catch (error) {
    trace("v2 model catalog unavailable", { sessionID, reason: error instanceof Error ? error.message : String(error) })
    return
  }
  const checked = new Map<string, boolean>()
  for (const candidate of candidates) {
    const { providerID, id, variant } = candidate
    if (isExcluded(providerID, id)) {
      trace("v2 Auto candidate skipped", { sessionID, model: formatModelRef(candidate), reason: "excluded by configuration" })
      continue
    }
    const model = models.find((entry) => entry.providerID === providerID && entry.id === id)
    if (!model?.enabled || (model.type && model.type !== "chat") || model.status === "deprecated") {
      trace("v2 Auto candidate skipped", { sessionID, model: formatModelRef(candidate), reason: "not enabled in the chat model catalog" })
      continue
    }
    if (variant && !model.variants.some((entry) => entry.id === variant)) {
      trace("v2 Auto candidate skipped", { sessionID, model: formatModelRef(candidate), reason: "configured reasoning variant is unavailable" })
      continue
    }
    if (providerID === ACP_PROVIDER_ID && model.package !== ACP_PACKAGE) {
      trace("v2 Auto candidate skipped", { sessionID, model: formatModelRef(candidate), reason: "not registered by the official Antigravity ACP bridge" })
      continue
    }

    const quota = quotaForModel(quotaDocument, candidate, quotaOptions)
    traceQuotaDecision(trace, sessionID, candidate, quota)
    if (quota.status !== "available" && quota.status !== "unrestricted") continue

    if (providerID !== ACP_PROVIDER_ID) {
      // Read only public connection metadata. Never resolve credentials.
      if (!checked.has(providerID)) {
        const connection = await ctx.integration.connection.active(providerID).catch(() => undefined)
        checked.set(providerID, connection?.type === "credential" && connection.method === "oauth" && !connection.status)
      }
      if (!checked.get(providerID)) {
        trace("v2 Auto candidate skipped", { sessionID, model: formatModelRef(candidate), reason: "provider has no active OAuth connection" })
        continue
      }
    }
    return candidate
  }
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

function readRoute(value: unknown): { model: ModelRef; selectedAt: number } | undefined {
  if (!value || typeof value !== "object" || !("model" in value) || !("selectedAt" in value)) return
  if (typeof value.selectedAt !== "number" || !Number.isFinite(value.selectedAt)) return
  const model = value.model
  if (!model || typeof model !== "object" || !("providerID" in model) || !("id" in model)) return
  if (typeof model.providerID !== "string" || !SUPPORTED_PROVIDERS.has(model.providerID) || typeof model.id !== "string" || !model.id) return
  const variant = "variant" in model ? model.variant : undefined
  if (variant !== undefined && typeof variant !== "string") return
  return {
    model: normalizeRef({ providerID: model.providerID, id: model.id, ...(variant === undefined ? {} : { variant }) }),
    selectedAt: value.selectedAt,
  }
}
