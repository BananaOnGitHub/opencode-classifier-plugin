import assert from "node:assert/strict"
import { EventEmitter, on } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { Plugin } from "@opencode/plugin"
import { resolveOptions } from "../src/config.ts"
import { classifyFreeModel, discoverFallbackCandidates } from "../src/routing/fallback.ts"
import { classifyProviderError, createProviderHealth } from "../src/routing/health.ts"
import { createSpendingController, parseOpenRouterAllowance } from "../src/routing/spending.ts"
import type { ModelRef } from "../src/types.ts"
import { setupV2 } from "../src/v2.ts"
import { hasCurrentTurnSideEffects } from "../src/v2-failover.ts"

const AUTO = { providerID: "jev-model-router", id: "auto" }

function quotaRow(id: string, window: string, percentRemaining: number) {
  const durationMinutes = window === "5h" ? 300 : window === "Weekly" ? 10_080 : 43_200
  return {
    id,
    name: id,
    resultType: "quota",
    acquisitionMethod: "local_cli",
    ownership: "maintained",
    authority: "provider_reported",
    window,
    windowDurationMinutes: durationMinutes,
    resetAt: Math.floor(Date.now() / 1000) + durationMinutes * 60,
    renderType: "percent",
    percentRemaining,
  }
}

function defaultQuotaExport(overrides: Record<string, unknown> = {}) {
  const fetchedAt = Math.floor(Date.now() / 1000)
  const ok = (entries: unknown[]) => ({ status: "ok", fetchedAt, entries })
  return {
    version: 3,
    exportedAt: fetchedAt,
    fromCache: true,
    cacheAgeSeconds: 0,
    providers: {
      openai: ok([
        quotaRow("openai.codex.five_hour", "5h", 85),
        quotaRow("openai.codex.weekly", "Weekly", 85),
      ]),
      "google-agy": ok([
        quotaRow("google-agy.gemini.five_hour", "5h", 85),
        quotaRow("google-agy.gemini.weekly", "Weekly", 85),
        quotaRow("google-agy.claude_gpt.five_hour", "5h", 85),
        quotaRow("google-agy.claude_gpt.weekly", "Weekly", 85),
      ]),
      copilot: ok([quotaRow("copilot.allowance", "Monthly", 85)]),
      ...overrides,
    },
  }
}

function catalogEntry(providerID: string, id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    modelID: id,
    providerID,
    enabled: true,
    status: "active",
    type: "chat",
    ...(providerID === "antigravity-acp" ? { package: "aisdk:antigravity-acp", time: { released: 0 }, cost: [] } : {}),
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    limit: { context: 200_000, output: 32_000 },
    variants: [{ id: "low" }, { id: "medium" }, { id: "high" }],
    ...overrides,
  }
}

function createMockHost(initial: ModelRef = AUTO) {
  const events = new EventEmitter()
  const storage = new Map<string, unknown>()
  const connections = new Map<string, unknown>([
    ["openai", { type: "credential", id: "openai-login", method: "oauth" }],
    ["github-copilot", { type: "credential", id: "copilot-login", method: "oauth" }],
    ["openrouter", { type: "credential", id: "or-key", method: "key" }],
  ])
  const sessions = new Map<string, {
    id: string
    model: ModelRef
    time: { updated: number }
    contextMessages: unknown[]
  }>([
    ["ses_1", { id: "ses_1", model: initial, time: { updated: 1 }, contextMessages: [] }],
  ])
  const switches: Array<{ sessionID: string; model: ModelRef }> = []
  let models: ReturnType<typeof catalogEntry>[] = []
  let quotaDoc: unknown = defaultQuotaExport()
  let quotaDir: string | undefined
  let nextFormDecision: { type: "reply"; approve: boolean } | { type: "cancel" } | undefined

  function pick(sessionID: string, model: ModelRef) {
    const ses = sessions.get(sessionID)!
    const previous = ses.model
    if (
      previous.providerID === model.providerID &&
      previous.id === model.id &&
      (previous.variant ?? "default") === (model.variant ?? "default")
    ) return
    ses.model = model
    ses.time.updated += 1
    events.emit("event", {
      type: "session.model.selected",
      created: ses.time.updated,
      data: { sessionID, model, previous },
    })
  }

  async function start(options: Record<string, any>) {
    quotaDir ??= await mkdtemp(join(tmpdir(), "classifier-phase4-"))
    const quotaPath = join(quotaDir, "quota-export.json")
    await writeFile(quotaPath, JSON.stringify(quotaDoc), "utf8")
    const effective = structuredClone(options)
    effective.routing ??= {}
    effective.routing.models ??= {}
    effective.routing.models.referenceCatalog ??= join(quotaDir, "missing-models.json")
    effective.routing.models.quota = { ...effective.routing.models.quota, exportPath: quotaPath }

    const hooks = new Map<string, Array<(event: any) => Promise<void>>>()
    const ctx = {
      options: effective,
      storage: {
        get: async (key: string) => structuredClone(storage.get(key)),
        set: async (key: string, value: unknown) => { storage.set(key, structuredClone(value)) },
        remove: async (key: string) => { storage.delete(key) },
      },
      provider: {
        async transform(callback: (editor: any) => void) {
          callback({ get: () => undefined, add: () => undefined })
        },
      },
      command: {
        async transform(callback: (editor: any) => void) {
          callback({ add: () => undefined })
        },
      },
      permission: { async hook() {} },
      session: {
        async hook(name: string, callback: (event: any) => Promise<void>) {
          hooks.set(name, [...(hooks.get(name) ?? []), callback])
        },
        get: async ({ sessionID }: { sessionID: string }) => structuredClone(sessions.get(sessionID)!),
        context: async ({ sessionID }: { sessionID: string }) => structuredClone(sessions.get(sessionID)?.contextMessages ?? []),
        form: {
          create: async (input: { sessionID: string; title: string; fields: unknown[] }) => {
            const formID = `form_${Date.now()}`
            if (nextFormDecision?.type === "reply") {
              const approve = nextFormDecision.approve
              queueMicrotask(() => {
                events.emit("event", {
                  type: "form.replied",
                  data: { id: formID, sessionID: input.sessionID, answer: { approve } },
                })
              })
            } else if (nextFormDecision?.type === "cancel") {
              queueMicrotask(() => {
                events.emit("event", {
                  type: "form.cancelled",
                  data: { id: formID, sessionID: input.sessionID },
                })
              })
            }
            return { id: formID, sessionID: input.sessionID, title: input.title, fields: input.fields }
          },
        },
        async switchModel(input: { sessionID: string; model: ModelRef }) {
          switches.push(input)
          pick(input.sessionID, input.model)
        },
        async switchAgent() {},
      },
      model: { list: async () => ({ data: models }) },
      integration: {
        connection: {
          active: async (id: string) => connections.get(id),
        },
      },
      event: {
        subscribe: ({ types, signal }: { types: string[]; signal: AbortSignal }) => {
          const stream = on(events, "event", { signal })
          return (async function* () {
            for await (const [event] of stream) {
              if (types.includes(event.type)) yield event
            }
          })()
        },
      },
    }

    const stop = await setupV2(ctx as unknown as Plugin.Context)
    return {
      stop,
      async prompt(text: string, sessionID = "ses_1") {
        const input = { sessionID, messageID: "msg_1", prompt: { text }, delivery: "steer" }
        for (const cb of hooks.get("prompt") ?? []) await cb(input)
      },
      async retry(event: {
        sessionID?: string
        model: { providerID: string; id: string }
        error: { type: string; message: string; status?: number; retryAfterMs?: number; response?: { body: string } }
        attempt?: number
        decision?: { retry: false } | { retry: true; delay: number }
      }) {
        const payload = {
          sessionID: event.sessionID ?? "ses_1",
          agent: "build",
          model: event.model,
          error: event.error,
          attempt: event.attempt ?? 1,
          decision: event.decision ?? ({ retry: false } as const),
        }
        for (const cb of hooks.get("retry") ?? []) await cb(payload)
        return payload
      },
      emit(event: unknown) {
        events.emit("event", event)
      },
    }
  }

  return {
    start,
    sessions,
    switches,
    connections,
    storage,
    pick,
    addSession: (id: string, model: ModelRef = AUTO) => {
      sessions.set(id, { id, model, time: { updated: 1 }, contextMessages: [] })
    },
    setFormDecision: (decision: typeof nextFormDecision) => { nextFormDecision = decision },
    setModels: (next: ReturnType<typeof catalogEntry>[]) => { models = next },
    setQuota: async (next: unknown) => {
      quotaDoc = next
      if (!quotaDir) quotaDir = await mkdtemp(join(tmpdir(), "classifier-phase4-"))
      await writeFile(join(quotaDir, "quota-export.json"), JSON.stringify(quotaDoc), "utf8")
    },
    cleanup: async () => {
      if (quotaDir) await rm(quotaDir, { recursive: true, force: true })
    },
  }
}

test("classifyFreeModel never mistakes missing or unverified zero pricing for free inference", () => {
  const now = Date.parse("2026-12-10T12:00:00Z")
  const freeOpts = resolveOptions({}, "v2").routing.models.fallback.free

  // Empty cost array (typical for subscriptions) or unverified zero cost is NOT free
  assert.equal(classifyFreeModel({ providerID: "openai", id: "gpt-5", cost: [] }, freeOpts, now).free, false)
  assert.equal(
    classifyFreeModel({ providerID: "custom-paid", id: "model-x", cost: [{ input: 0, output: 0 }] }, freeOpts, now).free,
    false,
  )
  // Paid OpenRouter model is NOT free
  assert.equal(
    classifyFreeModel({ providerID: "openrouter", id: "openai/gpt-5", cost: [{ input: 2, output: 10 }] }, freeOpts, now).free,
    false,
  )
  // Expired promotion is NOT free
  assert.equal(
    classifyFreeModel(
      {
        providerID: "openrouter",
        id: "promo-model",
        cost: [{ input: 1, output: 4 }],
        experimental: { promotion: { factor: 0, until: "2026-12-09" } },
      },
      freeOpts,
      now,
    ).free,
    false,
  )

  // Valid genuinely free models:
  assert.equal(
    classifyFreeModel({ providerID: "openrouter", id: "deepseek/r1:free", cost: [] }, freeOpts, now).free,
    true,
  )
  assert.equal(
    classifyFreeModel({ providerID: "opencode", id: "big-pickle", cost: [{ input: 0, output: 0 }] }, freeOpts, now).free,
    true,
  )
  assert.equal(
    classifyFreeModel(
      {
        providerID: "opencode",
        id: "promo-fast",
        cost: [{ input: 1, output: 4 }],
        experimental: { promotion: { factor: 0, until: "2026-12-11" } },
      },
      freeOpts,
      now,
    ).free,
    true,
  )
  // Virtual auto router is never a free fallback target
  assert.equal(
    classifyFreeModel({ providerID: "jev-model-router", id: "auto", cost: [{ input: 0, output: 0 }] }, freeOpts, now).free,
    false,
  )
})

test("fallback ordering prefers subscriptions first, then free models, then strictly opt-in OpenRouter", async (t) => {
  const mock = createMockHost()
  t.after(() => mock.cleanup())

  mock.setModels([
    catalogEntry("openai", "gpt-5.4"),
    catalogEntry("opencode", "big-pickle", { cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] }),
    catalogEntry("openrouter", "auto", { cost: [] }),
  ])

  // 1. With subscription quota healthy, subscription wins over free & OpenRouter
  const plugin = await mock.start({
    routing: {
      models: {
        enabled: true,
        discover: true,
        fallback: {
          free: { enabled: true },
          openrouter: { enabled: true, allowAutoRouter: true },
        },
        spending: { enabled: true, maxSpendUsd: 5, requireExportAllowance: false },
      },
    },
  })
  t.after(() => plugin.stop?.())

  await plugin.prompt("Fix typo in README.md")
  assert.equal(mock.sessions.get("ses_1")!.model.providerID, "openai")

  // 2. When subscription quota is exhausted, genuinely free model wins before OpenRouter
  await mock.setQuota(defaultQuotaExport({
    openai: { status: "ok", fetchedAt: Math.floor(Date.now() / 1000), entries: [quotaRow("openai.codex.five_hour", "5h", 0)] },
  }))
  await plugin.prompt("Fix another typo")
  assert.equal(mock.sessions.get("ses_1")!.model.providerID, "opencode")
  assert.equal(mock.sessions.get("ses_1")!.model.id, "big-pickle")

  // 3. When free fallback is also excluded/unavailable, paid OpenRouter does NOT run without spending enabled
  const mockNoSpend = createMockHost()
  t.after(() => mockNoSpend.cleanup())
  await mockNoSpend.setQuota(defaultQuotaExport({
    openai: { status: "ok", fetchedAt: Math.floor(Date.now() / 1000), entries: [quotaRow("openai.codex.five_hour", "5h", 0)] },
  }))
  mockNoSpend.setModels([
    catalogEntry("openai", "gpt-5.4"),
    catalogEntry("openrouter", "auto", { cost: [] }),
  ])
  const pluginNoSpend = await mockNoSpend.start({
    routing: {
      models: {
        enabled: true,
        discover: true,
        fallback: { openrouter: { enabled: true, allowAutoRouter: true } },
        // spending.enabled omitted -> defaults to false (must fail closed!)
      },
    },
  })
  t.after(() => pluginNoSpend.stop?.())
  await assert.rejects(pluginNoSpend.prompt("Try routing without spending controls"), /Auto has no eligible model/)
})

test("OpenRouter native auto router works when opted in and spending controls are verified", async (t) => {
  const mock = createMockHost()
  t.after(() => mock.cleanup())
  const nowSec = Math.floor(Date.now() / 1000)

  await mock.setQuota(defaultQuotaExport({
    openai: { status: "ok", fetchedAt: nowSec, entries: [quotaRow("openai.codex.five_hour", "5h", 0)] },
    openrouter: {
      status: "ok",
      fetchedAt: nowSec,
      entries: [{
        id: "openrouter.credits",
        name: "OpenRouter Credits",
        resultType: "balance",
        renderType: "value",
        value: "$4.00 / $10.00",
      }],
    },
  }))

  mock.setModels([
    catalogEntry("openai", "gpt-5.4"),
    catalogEntry("openrouter", "auto", { cost: [] }),
  ])

  const plugin = await mock.start({
    routing: {
      models: {
        enabled: true,
        discover: true,
        fallback: { openrouter: { enabled: true, allowAutoRouter: true } },
        spending: { enabled: true, maxSpendUsd: 5, conservativeUnpricedUsd: 0.4 },
      },
    },
  })
  t.after(() => plugin.stop?.())

  // Without explicit user approval, OpenRouter dispatch fails closed (no metered inference).
  mock.setFormDecision({ type: "cancel" })
  await assert.rejects(plugin.prompt("Refactor src/app.ts"), /Auto has no eligible model/)

  // With explicit single-request approval, OpenRouter native auto router dispatches once.
  mock.setFormDecision({ type: "reply", approve: true })
  await plugin.prompt("Refactor src/app.ts")
  assert.deepEqual(mock.sessions.get("ses_1")!.model, { providerID: "openrouter", id: "auto", variant: "low" })

  // Settle step cost and verify local spending ledger updated
  plugin.emit({
    type: "session.step.ended",
    created: 10,
    data: {
      sessionID: "ses_1",
      assistantMessageID: "a1",
      finish: "stop",
      cost: 0.12,
      tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  })
  await new Promise((r) => setTimeout(r, 15))
  const ledger = mock.storage.get("routing.spending.v1") as { localSpentUsd: number; reservations: unknown[] }
  assert.ok(Math.abs(ledger.localSpentUsd - 0.12) < 1e-6)
  assert.equal(ledger.reservations.length, 0)
})

test("spending controls fail closed on stale export data and enforce concurrent session reservations", async () => {
  const storageMap = new Map<string, unknown>()
  const storage = {
    get: async (k: string) => structuredClone(storageMap.get(k)),
    set: async (k: string, v: unknown) => { storageMap.set(k, structuredClone(v)) },
  }
  const now = Date.parse("2026-12-10T12:00:00Z")
  const nowSec = now / 1000

  // Stale OpenRouter export fails conservatively
  const staleAllowance = parseOpenRouterAllowance(
    {
      version: 3,
      exportedAt: nowSec,
      cacheAgeSeconds: 0,
      providers: {
        openrouter: {
          status: "ok",
          fetchedAt: nowSec - 1_200,
          entries: [{ id: "or", renderType: "value", value: "$8.00" }],
        },
      },
    },
    900,
    now,
  )
  assert.equal(staleAllowance.status, "stale")

  const spending = createSpendingController(
    storage,
    {
      enabled: true,
      maxSpendUsd: 0.9,
      maxRequestUsd: 1,
      conservativeUnpricedUsd: 0.5,
      requireExportAllowance: true,
      staleAfterSeconds: 900,
    },
    () => now,
  )

  const staleExport = {
    version: 3,
    exportedAt: nowSec,
    cacheAgeSeconds: 0,
    providers: {
      openrouter: {
        status: "ok",
        fetchedAt: nowSec - 1_200,
        entries: [{ id: "or", renderType: "value", value: "$8.00" }],
      },
    },
  }
  const staleCheck = await spending.checkAndReserve({
    sessionID: "s1",
    ref: "openrouter/auto",
    estimatedRequestUsd: 0.5,
    pricingComplete: false,
    rawExport: staleExport,
  })
  assert.equal(staleCheck.allowed, false)
  assert.match(staleCheck.reason, /stale/)

  // Concurrent sessions against a $0.90 budget ($5.00 external key remaining):
  // First $0.50 reservation succeeds, concurrent second $0.50 reservation is blocked!
  const freshExport = {
    version: 3,
    exportedAt: nowSec,
    cacheAgeSeconds: 0,
    providers: {
      openrouter: {
        status: "ok",
        fetchedAt: nowSec - 10,
        entries: [{ id: "or", renderType: "value", value: "$5.00 remaining" }],
      },
    },
  }
  const [r1, r2] = await Promise.all([
    spending.checkAndReserve({ sessionID: "s1", ref: "openrouter/auto", estimatedRequestUsd: 0.5, pricingComplete: false, rawExport: freshExport }),
    spending.checkAndReserve({ sessionID: "s2", ref: "openrouter/auto", estimatedRequestUsd: 0.5, pricingComplete: false, rawExport: freshExport }),
  ])
  assert.equal([r1.allowed, r2.allowed].filter(Boolean).length, 1)
  assert.equal([r1.allowed, r2.allowed].filter((v) => !v).length, 1)

  // If external key allowance ($0.30) is tighter than local budget ($0.90), external limit wins!
  const winnerRes = r1.allowed ? r1.reservationID! : r2.reservationID!
  await spending.release(winnerRes)
  const tighterExternal = {
    ...freshExport,
    providers: {
      openrouter: {
        status: "ok",
        fetchedAt: nowSec - 5,
        entries: [{ id: "or", renderType: "value", value: "$0.30" }],
      },
    },
  }
  const blockedByKey = await spending.checkAndReserve({
    sessionID: "s3",
    ref: "openrouter/auto",
    estimatedRequestUsd: 0.5,
    pricingComplete: false,
    rawExport: tighterExternal,
  })
  assert.equal(blockedByKey.allowed, false)
  assert.match(blockedByKey.reason, /\$0\.3000/)
})

test("error classification and health tracker apply scoped cooldowns and respect retry/reset timestamps", () => {
  let now = Date.parse("2026-12-10T12:00:00Z")
  const health = createProviderHealth(() => now, 60_000)

  // Shared quota pool exhaustion cools down only the affected AGY family pool
  const quotaErr = classifyProviderError(
    { type: "provider", message: "5-hour quota exceeded, resets at 2026-12-10T12:30:00Z", status: 429 },
    now,
  )
  assert.equal(quotaErr.category, "quota_exhausted")
  assert.equal(quotaErr.scope, "pool")
  assert.equal(quotaErr.retryAfterMs, 30 * 60_000)

  health.recordFailure({ providerID: "antigravity-acp", id: "claude-sonnet-4-6", poolID: "google-agy:claude_gpt" }, quotaErr)
  assert.equal(health.isTargetCoolingDown({ providerID: "antigravity-acp", id: "claude-opus-4-6", poolID: "google-agy:claude_gpt" }).coolingDown, true)
  assert.equal(health.isTargetCoolingDown({ providerID: "antigravity-acp", id: "gemini-3-pro", poolID: "google-agy:gemini" }).coolingDown, false)

  // Model-scoped rate limit respects retryAfterMs without blocking sibling models on same provider
  const modelRateErr = classifyProviderError(
    { type: "rate_limit", message: "Too many requests", status: 429, retryAfterMs: 45_000 },
    now,
  )
  assert.equal(modelRateErr.category, "rate_limit")
  assert.equal(modelRateErr.scope, "model")
  health.recordFailure({ providerID: "openai", id: "gpt-5.4", poolID: "openai" }, modelRateErr)
  assert.equal(health.isTargetCoolingDown({ providerID: "openai", id: "gpt-5.4", poolID: "openai" }).coolingDown, true)
  assert.equal(health.isTargetCoolingDown({ providerID: "openai", id: "gpt-5-mini", poolID: "openai" }).coolingDown, false)

  now += 45_000
  assert.equal(health.isTargetCoolingDown({ providerID: "openai", id: "gpt-5.4", poolID: "openai" }).coolingDown, false)

  // Auth failure cools down the entire provider; generic 400 invalid_request is non-retryable
  const authErr = classifyProviderError({ type: "auth", message: "Unauthorized API key", status: 401 }, now)
  assert.equal(authErr.category, "auth")
  assert.equal(authErr.scope, "provider")

  const badReq = classifyProviderError({ type: "invalid_request", message: "malformed json schema", status: 400 }, now)
  assert.equal(badReq.category, "invalid_request")
  assert.equal(badReq.retryable, false)
})

test("retry hook switches cross-provider cleanly, bounds retries, preserves manual models, and blocks side-effect replays", async (t) => {
  const mock = createMockHost()
  t.after(() => mock.cleanup())

  mock.setModels([
    catalogEntry("antigravity-acp", "gemini-3-pro"),
    catalogEntry("openai", "gpt-5.4"),
    catalogEntry("github-copilot", "gpt-5"),
  ])

  const plugin = await mock.start({
    routing: {
      models: {
        enabled: true,
        discover: true,
        failover: { maxRetries: 1 },
        profiles: {
          "antigravity-acp/gemini-3-pro": { tier: "balanced", coding: 0.9, speed: 0.7 },
          "openai/gpt-5.4": { tier: "balanced", coding: 0.85, speed: 0.6 },
          "github-copilot/gpt-5": { tier: "balanced", coding: 0.8, speed: 0.6 },
        },
      },
    },
  })
  t.after(() => plugin.stop?.())

  // Turn 1 starts on ACP (10% reserve vs OpenAI 25% reserve)
  await plugin.prompt("Implement helper in src/util.ts")
  assert.equal(mock.sessions.get("ses_1")!.model.providerID, "antigravity-acp")

  // Simulated failure on ACP (even with ACP's provider hook having set retry: false) switches cross-provider
  // (Copilot at 85% with 10% reserve outscores OpenAI at 85% with 25% reserve)
  const retry1 = await plugin.retry({
    model: { providerID: "antigravity-acp", id: "gemini-3-pro" },
    error: { type: "provider", message: "service unavailable", status: 503 },
    attempt: 1,
    decision: { retry: false },
  })
  assert.deepEqual(retry1.decision, { retry: true, delay: 0 })
  assert.equal(mock.sessions.get("ses_1")!.model.providerID, "github-copilot")

  // Second retry in same turn exceeds maxRetries: 1 -> does NOT switch to OpenAI
  const retry2 = await plugin.retry({
    model: { providerID: "github-copilot", id: "gpt-5" },
    error: { type: "provider", message: "rate limited", status: 429 },
    attempt: 2,
    decision: { retry: false },
  })
  assert.deepEqual(retry2.decision, { retry: false })
  assert.equal(mock.sessions.get("ses_1")!.model.providerID, "github-copilot")

  // New turn with partial tool execution in current turn refuses blind replay
  await plugin.prompt("Run edit on src/util.ts")
  const activeModel = mock.sessions.get("ses_1")!.model
  mock.sessions.get("ses_1")!.contextMessages = [
    { type: "user", id: "u1" },
    {
      type: "assistant",
      id: "a1",
      content: [{ type: "tool", id: "t1", name: "bash", executed: true, state: { status: "completed" } }],
    },
  ]
  assert.equal(hasCurrentTurnSideEffects(mock.sessions.get("ses_1")!.contextMessages).safe, false)

  const retryWithTool = await plugin.retry({
    model: { providerID: activeModel.providerID, id: activeModel.id },
    error: { type: "provider", message: "network reset", status: 502 },
    attempt: 1,
    decision: { retry: false },
  })
  assert.deepEqual(retryWithTool.decision, { retry: false })

  // Manual model selection is never hijacked by retry failover
  mock.pick("ses_1", { providerID: "github-copilot", id: "gpt-5" })
  await new Promise((r) => setImmediate(r))
  mock.sessions.get("ses_1")!.contextMessages = []
  const manualRetry = await plugin.retry({
    model: { providerID: "github-copilot", id: "gpt-5" },
    error: { type: "provider", message: "overloaded", status: 529 },
    attempt: 1,
    decision: { retry: true, delay: 1_500 },
  })
  assert.deepEqual(manualRetry.decision, { retry: true, delay: 1_500 })
  assert.equal(mock.sessions.get("ses_1")!.model.providerID, "github-copilot")
})

test("discoverFallbackCandidates supports OpenRouter models and respects allowAutoRouter flag", () => {
  const catalog = [
    catalogEntry("openrouter", "auto", { cost: [] }),
    catalogEntry("openrouter", "anthropic/claude-sonnet-4", { cost: [{ input: 3, output: 15 }] }),
    catalogEntry("openrouter", "qwen/qwen3-coder:free", { cost: [] }),
  ]

  const withAuto = discoverFallbackCandidates(
    catalog,
    {
      free: { enabled: true, providers: [], models: [] },
      openrouter: { enabled: true, models: [], allowAutoRouter: true },
    },
    () => false,
  )
  assert.deepEqual(withAuto.free.map((c) => c.ref.id), ["qwen/qwen3-coder:free"])
  assert.deepEqual(withAuto.openrouter.map((c) => c.ref.id), ["auto", "anthropic/claude-sonnet-4"])
  assert.equal(withAuto.openrouter[0]?.isOpenRouterAuto, true)

  const withoutAuto = discoverFallbackCandidates(
    catalog,
    {
      free: { enabled: false, providers: [], models: [] },
      openrouter: { enabled: true, models: [], allowAutoRouter: false },
    },
    () => false,
  )
  assert.deepEqual(withoutAuto.openrouter.map((c) => c.ref.id), ["anthropic/claude-sonnet-4"])
})
