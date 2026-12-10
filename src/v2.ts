import type { Plugin } from "@opencode/plugin"
import { judgeCapabilities } from "./capabilities/judge.ts"
import { createCapabilitySelector } from "./capabilities/selection.ts"
import { classifyPermission, classifyRoute } from "./classifier.ts"
import { resolveOptions, truncate } from "./config.ts"
import { filterLargeToolContext } from "./context.ts"
import { JevClient } from "./jev.ts"
import { decidePermission } from "./permission.ts"
import { createTracer, type Trace } from "./trace.ts"
import type { ResolvedOptions } from "./types.ts"
import { setupAutoRouting } from "./v2-auto.ts"
import { narrowRequestCapabilities, pinnedCapabilityKeys } from "./v2-capabilities.ts"
import { isDiagnosticReportPrompt } from "./v2-diagnostics.ts"

export async function setupV2(ctx: Plugin.Context): Promise<(() => void) | undefined> {
  const options = resolveOptions(ctx.options, "v2")
  const trace = createTracer(options)
  const cleanupAuto = await setupAutoRouting(ctx, options.routing.models, trace, options)
  try {
    const cleanupExtras = await setupOptionalFeatures(ctx, options, trace)
    return () => {
      cleanupAuto?.()
      cleanupExtras?.()
    }
  } catch (error) {
    cleanupAuto?.()
    throw error
  }
}

/** Jev-backed features are independent opt-ins and never part of Auto routing. */
async function setupOptionalFeatures(ctx: Plugin.Context, options: ResolvedOptions, trace: Trace) {
  const { autoMode, context, routing } = options
  const filtersContext = context.capabilities.enabled || context.toolOutput.enabled
  if (!autoMode.enabled && !filtersContext && !routing.agents.enabled) return
  const jev = new JevClient(options)
  if (autoMode.enabled) await setupPermissionHook(ctx, options, trace, jev)
  if (!filtersContext && !routing.agents.enabled) return

  const tasks = new Map<string, string>()
  await ctx.session.hook("prompt", async (promptEvent) => {
    if (isDiagnosticReportPrompt(promptEvent)) return
    const { sessionID, prompt } = promptEvent
    const task = truncate(prompt.text.trim() || "[non-text user request]", options.privacy.maxPromptChars)
    if (filtersContext) tasks.set(sessionID, task)
    if (!routing.agents.enabled) return
    try {
      const route = await classifyRoute(jev, options, task)
      const agent = route.domain && routing.agents.byDomain[route.domain]
      if (agent && (route.domainProbability ?? 0) >= routing.agents.minimumProbability) {
        await ctx.session.switchAgent({ sessionID, agent })
      }
    } catch {
      trace("v2 agent routing failed", { sessionID })
    }
  })
  if (!filtersContext) return

  const toolOutputCache = new Map<string, string | undefined>()
  const capabilities = createCapabilitySelector(
    (task, candidates) => judgeCapabilities(jev, options, task, candidates),
    pinnedCapabilityKeys(context.capabilities.alwaysInclude),
  )
  await ctx.session.hook("context", async (event) => {
    const task = tasks.get(event.sessionID)
    if (!task) return
    if (context.capabilities.enabled) {
      try {
        await narrowRequestCapabilities(capabilities, event, task, trace)
      } catch {
        trace("v2 capability narrowing failed", { sessionID: event.sessionID })
      }
    }
    if (context.toolOutput.enabled) {
      try {
        await filterLargeToolContext(jev, options, task, event.messages as unknown[], toolOutputCache)
      } catch {
        // Keep the original context on failure.
      }
    }
  })

  const controller = new AbortController()
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: controller.signal })) {
        const { sessionID } = event.data
        tasks.delete(sessionID)
        capabilities.forget(sessionID)
        for (const key of toolOutputCache.keys()) {
          if (key.startsWith(`${sessionID}:`)) toolOutputCache.delete(key)
        }
      }
    } catch {
      if (!controller.signal.aborted) trace("v2 context cleanup event stream stopped", {})
    }
  })()
  return () => controller.abort()
}

interface CachedPermission {
  effect: "allow" | "ask" | "deny"
  message?: string
  expires: number
}

async function setupPermissionHook(ctx: Plugin.Context, options: ResolvedOptions, trace: Trace, jev: JevClient) {
  const cache = new Map<string, CachedPermission>()
  await ctx.permission.hook("evaluate", async (event) => {
    if (event.effect !== "ask") return
    const { action } = event
    const resources = [...event.resources]
    const request = {
      action,
      resources,
      ...(options.privacy.includePermissionMetadata && event.metadata
        ? { metadata: event.metadata as Record<string, unknown> }
        : {}),
    }
    const key = `${action}\u0000${resources.join("\u0000")}`
    const cached = cache.get(key)
    if (cached && cached.expires > Date.now()) {
      event.effect = cached.effect
      if (cached.message !== undefined) event.message = cached.message
      return
    }
    cache.delete(key)

    try {
      const signals = await classifyPermission(jev, options, request)
      const decision = decidePermission(event.effect, signals, options, request)
      const message = decision.effect === "allow" ? undefined : decision.reason
      cache.set(key, {
        effect: decision.effect,
        ...(message === undefined ? {} : { message }),
        expires: Date.now() + 45_000,
      })
      if (cache.size > 256) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) cache.delete(oldest)
      }
      event.effect = decision.effect
      if (message !== undefined) event.message = message
    } catch {
      trace("v2 permission classification failed", { action })
    }
  })
}
