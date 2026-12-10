import assert from "node:assert/strict"
import { EventEmitter, on } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { Plugin } from "@opencode/plugin"
import { resolveOptions } from "../src/config.ts"
import { classifyTaskLocally, localRequirementsFor } from "../src/routing/local-classifier.ts"
import { expiringShareOf } from "../src/routing/pace.ts"
import { profileResolver } from "../src/routing/profile-source.ts"
import { buildReferenceIndex, EMPTY_REFERENCE_INDEX } from "../src/routing/reference.ts"
import { createSpeedTracker } from "../src/routing/speed.ts"
import type { ModelRef } from "../src/types.ts"
import { setupV2 } from "../src/v2.ts"

const AUTO = { providerID: "jev-model-router", id: "auto" }

function quotaRow(
  id: string,
  window: string,
  percentRemaining: number,
  options: { resetSecondsLeft?: number; durationMinutes?: number } = {},
) {
  const durationMinutes = options.durationMinutes ?? (window === "5h" ? 300 : window === "Weekly" ? 10_080 : 43_200)
  const resetSecondsLeft = options.resetSecondsLeft ?? durationMinutes * 60
  return {
    id,
    name: id,
    resultType: "quota",
    acquisitionMethod: "local_cli",
    ownership: "maintained",
    authority: "provider_reported",
    window,
    windowDurationMinutes: durationMinutes,
    resetAt: Math.floor(Date.now() / 1000) + resetSecondsLeft,
    renderType: "percent",
    percentRemaining,
  }
}

function defaultQuota(overrides: {
  openai?: ReturnType<typeof quotaRow>[]
  agy?: ReturnType<typeof quotaRow>[]
  copilot?: ReturnType<typeof quotaRow>[]
} = {}) {
  const fetchedAt = Math.floor(Date.now() / 1000)
  const ok = (entries: unknown[]) => ({ status: "ok", fetchedAt, entries })
  return {
    version: 3,
    exportedAt: fetchedAt,
    fromCache: true,
    cacheAgeSeconds: 0,
    providers: {
      openai: ok(overrides.openai ?? [
        quotaRow("openai.codex.five_hour", "5h", 85),
        quotaRow("openai.codex.weekly", "Weekly", 85),
      ]),
      "google-agy": ok(overrides.agy ?? [
        quotaRow("google-agy.gemini.five_hour", "5h", 85),
        quotaRow("google-agy.gemini.weekly", "Weekly", 85),
        quotaRow("google-agy.claude_gpt.five_hour", "5h", 85),
        quotaRow("google-agy.claude_gpt.weekly", "Weekly", 85),
      ]),
      copilot: ok(overrides.copilot ?? [quotaRow("copilot.allowance", "Monthly", 85)]),
    },
  }
}

function catalogEntry(
  providerID: string,
  id: string,
  overrides: Record<string, unknown> = {},
) {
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
  ])
  const switches: Array<{ sessionID: string; model: ModelRef }> = []
  let models: ReturnType<typeof catalogEntry>[] = []
  let quotaDoc: unknown = defaultQuota()
  let quotaDir: string | undefined
  let sessionContextMessages: unknown[] = []
  const session: {
    id: string
    model: ModelRef
    agent?: string
    tokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
    time: { updated: number }
  } = {
    id: "ses_p3",
    model: initial,
    time: { updated: 1 },
  }

  function pick(model: ModelRef) {
    const previous = session.model
    if (
      previous.providerID === model.providerID &&
      previous.id === model.id &&
      (previous.variant ?? "default") === (model.variant ?? "default")
    ) return
    session.model = model
    session.time.updated += 1
    events.emit("event", {
      type: "session.model.selected",
      created: session.time.updated,
      data: { sessionID: session.id, model, previous },
    })
  }

  async function start(options: Record<string, any>) {
    quotaDir ??= await mkdtemp(join(tmpdir(), "classifier-phase3-"))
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
        get: async () => structuredClone(session),
        context: async () => structuredClone(sessionContextMessages),
        async switchModel(input: { sessionID: string; model: ModelRef }) {
          switches.push(input)
          pick(input.model)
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
      async prompt(text: string, files?: Array<{ uri: string; name?: string; mime?: string }>) {
        const input = {
          sessionID: session.id,
          messageID: "msg_1",
          prompt: { text, ...(files ? { files } : {}) },
          delivery: "steer",
        }
        for (const cb of hooks.get("prompt") ?? []) await cb(input)
      },
      explain(): any {
        return (storage.get(`routing.auto.v1/${session.id}`) as any)?.lastDecision
      },
    }
  }

  return {
    start,
    session,
    switches,
    storage,
    setModels: (next: ReturnType<typeof catalogEntry>[]) => { models = next },
    setSessionContext: (messages: unknown[]) => { sessionContextMessages = messages },
    setQuota: async (next: unknown) => {
      quotaDoc = next
      if (!quotaDir) quotaDir = await mkdtemp(join(tmpdir(), "classifier-phase3-"))
      await writeFile(join(quotaDir, "quota-export.json"), JSON.stringify(quotaDoc), "utf8")
    },
    cleanup: async () => {
      if (quotaDir) await rm(quotaDir, { recursive: true, force: true })
    },
  }
}

test("local deterministic classifier distinguishes simple edits, standard coding, deep debugging, research, vision, and risk", () => {
  const opts = resolveOptions({}, "v2")

  const simple = localRequirementsFor({ promptText: "Fix the typo in README.md" }, opts)
  assert.equal(simple.complexity, "fast")
  assert.equal(simple.tier, "economy")
  assert.equal(simple.maxEffort, "low")
  assert.equal(simple.prefersSpeed, true)
  assert.equal(simple.needsVision, false)
  assert.equal(simple.classificationSource, "local")

  const qa = localRequirementsFor({ promptText: "What is a mutex?" }, opts)
  assert.equal(qa.complexity, "fast")
  assert.equal(qa.needsTools, false)

  const standard = localRequirementsFor(
    { promptText: "Implement a retry helper in src/client.ts and add unit tests for 429 responses." },
    opts,
  )
  assert.equal(standard.complexity, "normal")
  assert.equal(standard.tier, "balanced")
  assert.equal(standard.needsTools, true)
  assert.ok((standard.coding ?? 0) >= 0.7)

  const deepDebug = localRequirementsFor(
    {
      promptText:
        "Investigate the intermittent race condition and deadlock in our async queue across modules, find the root cause, and design a state machine fix.",
    },
    opts,
  )
  assert.equal(deepDebug.complexity, "deep")
  assert.equal(deepDebug.tier, "advanced")
  assert.ok(deepDebug.deepReasoning >= 0.72)

  const research = localRequirementsFor(
    {
      promptText:
        "Investigate and audit across the entire codebase how quota windows are parsed, compare all callers, and trace edge cases.",
    },
    opts,
  )
  assert.ok(research.research >= 0.58)
  assert.equal(research.maxEffort, "max")

  const highRisk = localRequirementsFor(
    { promptText: "Deploy the production database migration and rotate OAuth encryption credentials." },
    opts,
  )
  assert.ok(highRisk.highRisk >= 0.72)
  assert.equal(highRisk.tier, "advanced")
  assert.equal(highRisk.maxEffort, "max")

  const dockerMention = classifyTaskLocally({ promptText: "Update the docker image tag in Dockerfile" })
  assert.equal(dockerMention.context.needsVision, false)

  const screenshotPrompt = classifyTaskLocally({
    promptText: "What error is shown here?",
    files: [{ uri: "file:///tmp/error.png", name: "error.png" }],
  })
  assert.equal(screenshotPrompt.context.needsVision, true)
})

test("expiringShareOf identifies capacity about to expire unused without rewarding tight windows", () => {
  const now = Date.parse("2026-12-10T12:00:00Z")
  const fiveHours = 18_000
  const expiring = expiringShareOf(
    {
      id: "5h",
      label: "5h",
      windowSecs: fiveHours,
      usedPercent: 15, // 85% remaining
      resetsAt: new Date(now + 30 * 60 * 1000).toISOString(), // 10% time left
      dimension: "inference",
    },
    now,
  )
  const fresh = expiringShareOf(
    {
      id: "5h",
      label: "5h",
      windowSecs: fiveHours,
      usedPercent: 15, // 85% remaining
      resetsAt: new Date(now + 4.5 * 3600 * 1000).toISOString(), // 90% time left (on/ahead of burn)
      dimension: "inference",
    },
    now,
  )
  assert.ok(expiring > 0.5)
  assert.equal(fresh, 0)
})

test("profileResolver merges configurable overrides and matches models.dev effort/dot variants", () => {
  const reference = buildReferenceIndex({
    anthropic: {
      models: {
        "claude-sonnet-4.5": { family: "claude", reasoning: true, cost: { input: 3, output: 15 } },
      },
    },
    google: {
      models: {
        "gemini-3-pro": { family: "gemini", reasoning: true, cost: { input: 2, output: 12 } },
      },
    },
  })
  const resolve = profileResolver({
    reference,
    speed: createSpeedTracker(),
    now: () => Date.now(),
    overrides: {
      "openai/gpt-5*": { tier: "advanced", coding: 0.96, reasoning: 0.94 },
    },
  })

  const customOpenAI = resolve({
    providerID: "openai",
    modelID: "gpt-5.4-codex",
    name: "GPT 5.4 Codex",
    context: 200_000,
    output: 32_000,
    inputModalities: ["text"],
    tools: true,
    variantIDs: ["low", "high"],
    variantSettings: {},
    costPerMTok: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  })
  assert.equal(customOpenAI.tier, "advanced")
  assert.equal(customOpenAI.coding, 0.96)

  // ACP model with time.released = 0 and effort suffix still resolves models.dev profile
  const acpGemini = resolve({
    providerID: "antigravity-acp",
    modelID: "gemini-3-pro-high",
    name: "Gemini 3 Pro High",
    context: 1_000_000,
    output: 64_000,
    inputModalities: ["text", "image"],
    tools: true,
    variantIDs: ["low", "high"],
    variantSettings: {},
    costPerMTok: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  })
  assert.equal(acpGemini.tier, "advanced")

  const copilotSonnet = resolve({
    providerID: "github-copilot",
    modelID: "claude-sonnet-4-5",
    name: "Claude Sonnet 4.5",
    context: 200_000,
    output: 32_000,
    inputModalities: ["text"],
    tools: true,
    variantIDs: ["low", "high"],
    variantSettings: {},
    costPerMTok: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  })
  assert.equal(copilotSonnet.tier, "advanced")

  const emptyResolve = profileResolver({ reference: EMPTY_REFERENCE_INDEX, speed: createSpeedTracker(), now: () => Date.now() })
  assert.equal(
    emptyResolve({
      providerID: "antigravity-acp",
      modelID: "unknown-acp-model",
      name: "Unknown",
      context: 200_000,
      output: 16_000,
      inputModalities: ["text"],
      tools: true,
      variantIDs: [],
      variantSettings: {},
      costPerMTok: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }).tier,
    "economy",
  )
})

test("Auto discovers live catalog models and variants without hardcoded lists and honors profiles", async (t) => {
  const mock = createMockHost()
  t.after(() => mock.cleanup())
  let fetches = 0
  t.mock.method(globalThis, "fetch", async () => {
    fetches += 1
    throw new Error("unexpected network fetch")
  })

  mock.setModels([
    catalogEntry("openai", "gpt-5.4", { variants: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }] }),
    catalogEntry("antigravity-acp", "gemini-3-flash", {
      limit: { context: 1_000_000, output: 64_000 },
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      variants: [{ id: "low" }, { id: "high" }],
    }),
    catalogEntry("github-copilot", "gpt-4.1-mini", {
      limit: { context: 64_000, output: 16_000 },
      variants: [{ id: "low" }],
    }),
  ])

  const plugin = await mock.start({
    routing: {
      models: {
        enabled: true,
        discover: true,
        profiles: {
          "openai/gpt-5.4": { tier: "advanced", coding: 0.95, reasoning: 0.95, speed: 0.4 },
          "antigravity-acp/gemini-3-flash": { tier: "economy", coding: 0.72, speed: 0.95 },
          "github-copilot/gpt-4.1-mini": { tier: "economy", coding: 0.65, speed: 0.85 },
        },
      },
    },
  })
  t.after(() => plugin.stop?.())

  // 1. Simple mechanical task picks fast economy model with low effort
  await plugin.prompt("Fix the typo in README.md")
  assert.equal(mock.session.model.providerID, "antigravity-acp")
  assert.equal(mock.session.model.id, "gemini-3-flash")
  assert.equal(mock.session.model.variant, "low")

  const explain1 = plugin.explain()
  assert.equal(explain1.classification.tier, "economy")
  assert.equal(explain1.classification.source, "local")
  assert.equal(explain1.selected.ref, "antigravity-acp/gemini-3-flash")
  assert.equal(explain1.selected.effort, "low")
  assert.ok(explain1.selected.scoreBreakdown)

  // 2. Deep architecture + security task overrides stickiness because economy tier fails quality floor
  await plugin.prompt(
    "Architect a zero-knowledge OAuth credential rotation state machine and fix the race condition across modules in production.",
  )
  assert.equal(mock.session.model.providerID, "openai")
  assert.equal(mock.session.model.id, "gpt-5.4")
  assert.equal(mock.session.model.variant, "xhigh")

  const explain2 = plugin.explain()
  assert.equal(explain2.classification.tier, "advanced")
  assert.ok(explain2.exclusions.some((e: any) => e.ref === "antigravity-acp/gemini-3-flash" && /below the required floor advanced|reasoning ladder tops out/.test(e.reason)))
  assert.equal(fetches, 0)
})

test("Auto selects vision and long-context capable models when required by the task", async (t) => {
  const mock = createMockHost()
  t.after(() => mock.cleanup())

  mock.setModels([
    catalogEntry("openai", "gpt-5.4-text", {
      limit: { context: 128_000, output: 32_000 },
      capabilities: { tools: true, input: ["text"], output: ["text"] },
    }),
    catalogEntry("antigravity-acp", "gemini-3-pro", {
      limit: { context: 1_000_000, output: 64_000 },
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    }),
  ])

  const plugin = await mock.start({
    routing: {
      models: {
        enabled: true,
        discover: true,
        profiles: {
          "openai/gpt-5.4-text": { tier: "balanced", coding: 0.9, speed: 0.7 },
          "antigravity-acp/gemini-3-pro": { tier: "balanced", coding: 0.85, speed: 0.6 },
        },
      },
    },
  })
  t.after(() => plugin.stop?.())

  // Long context (> 128k) + image attachment must pick gemini-3-pro and reject gpt-5.4-text
  mock.setSessionContext([
    { type: "assistant", tokens: { input: 140_000, output: 2_000, cache: { read: 10_000, write: 0 } } },
  ])
  await plugin.prompt("Inspect this screenshot and fix the layout bug", [
    { uri: "file:///tmp/ui.png", name: "ui.png", mime: "image/png" },
  ])

  assert.equal(mock.session.model.providerID, "antigravity-acp")
  assert.equal(mock.session.model.id, "gemini-3-pro")
  const explain = plugin.explain()
  assert.equal(explain.classification.needsVision, true)
  assert.ok(explain.exclusions.some((e: any) => e.ref === "openai/gpt-5.4-text" && /vision/.test(e.reason)))
})

test("Auto prefers expiring subscription capacity across simultaneous windows", async (t) => {
  const mock = createMockHost()
  t.after(() => mock.cleanup())

  // Both models have identical profiles; Copilot is Unlimited, while AGY Gemini has
  // 85% remaining with only 30 minutes left in its 5h window AND 90% left with 12h left in Weekly.
  await mock.setQuota(
    defaultQuota({
      agy: [
        quotaRow("google-agy.gemini.five_hour", "5h", 85, { resetSecondsLeft: 1800, durationMinutes: 300 }),
        quotaRow("google-agy.gemini.weekly", "Weekly", 90, { resetSecondsLeft: 43_200, durationMinutes: 10_080 }),
      ],
      copilot: [
        {
          id: "copilot.allowance",
          name: "Copilot Unlimited",
          resultType: "quota",
          acquisitionMethod: "remote_api",
          ownership: "maintained",
          authority: "provider_reported",
          renderType: "value",
          value: "Unlimited",
        } as any,
      ],
    }),
  )

  mock.setModels([
    catalogEntry("antigravity-acp", "gemini-3-pro", { variants: [{ id: "medium" }] }),
    catalogEntry("github-copilot", "gpt-5", { variants: [{ id: "medium" }] }),
  ])

  const plugin = await mock.start({
    routing: {
      models: {
        enabled: true,
        discover: true,
        profiles: {
          "antigravity-acp/gemini-3-pro": { tier: "balanced", coding: 0.85, reasoning: 0.85, research: 0.85, speed: 0.6 },
          "github-copilot/gpt-5": { tier: "balanced", coding: 0.85, reasoning: 0.85, research: 0.85, speed: 0.6 },
        },
      },
    },
  })
  t.after(() => plugin.stop?.())

  await plugin.prompt("Update src/service.ts to validate input fields")
  assert.equal(mock.session.model.providerID, "antigravity-acp")
  const agyCandidate = plugin.explain().candidates.find((c: any) => c.ref === "antigravity-acp/gemini-3-pro")
  assert.ok(agyCandidate.scoreBreakdown.expiringBonus > 0)

  // Now tighten AGY's Weekly window (25% remaining with 6 days left) while keeping 5h at 85%:
  // the tight simultaneous Weekly window must prevent expiring bonus and let Unlimited Copilot win!
  const mock2 = createMockHost()
  t.after(() => mock2.cleanup())
  await mock2.setQuota(
    defaultQuota({
      agy: [
        quotaRow("google-agy.gemini.five_hour", "5h", 85, { resetSecondsLeft: 1800, durationMinutes: 300 }),
        quotaRow("google-agy.gemini.weekly", "Weekly", 25, { resetSecondsLeft: 6 * 86_400, durationMinutes: 10_080 }),
      ],
      copilot: [
        {
          id: "copilot.allowance",
          name: "Copilot Unlimited",
          resultType: "quota",
          acquisitionMethod: "remote_api",
          ownership: "maintained",
          authority: "provider_reported",
          renderType: "value",
          value: "Unlimited",
        } as any,
      ],
    }),
  )
  mock2.setModels([
    catalogEntry("antigravity-acp", "gemini-3-pro", { variants: [{ id: "medium" }] }),
    catalogEntry("github-copilot", "gpt-5", { variants: [{ id: "medium" }] }),
  ])
  const plugin2 = await mock2.start({
    routing: {
      models: {
        enabled: true,
        discover: true,
        profiles: {
          "antigravity-acp/gemini-3-pro": { tier: "balanced", coding: 0.85, reasoning: 0.85, research: 0.85, speed: 0.6 },
          "github-copilot/gpt-5": { tier: "balanced", coding: 0.85, reasoning: 0.85, research: 0.85, speed: 0.6 },
        },
      },
    },
  })
  t.after(() => plugin2.stop?.())

  await plugin2.prompt("Update src/service.ts to validate input fields")
  assert.equal(mock2.session.model.providerID, "github-copilot")
  const tightAgy = plugin2.explain().candidates.find((c: any) => c.ref === "antigravity-acp/gemini-3-pro")
  assert.equal(tightAgy.scoreBreakdown.expiringBonus, 0)
})

test("session stickiness, cache-loss friction, and ACP handoff friction prevent thrashing while allowing variant escalation and quota failover", async (t) => {
  const mock = createMockHost()
  t.after(() => mock.cleanup())

  // Turn 1: ACP has slightly higher quota (85% vs 75%), so ACP is selected.
  await mock.setQuota(
    defaultQuota({
      agy: [
        quotaRow("google-agy.gemini.five_hour", "5h", 85),
        quotaRow("google-agy.gemini.weekly", "Weekly", 85),
      ],
      openai: [
        quotaRow("openai.codex.five_hour", "5h", 85),
        quotaRow("openai.codex.weekly", "Weekly", 85),
      ],
    }),
  )
  mock.setModels([
    catalogEntry("antigravity-acp", "gemini-3-pro", { variants: [{ id: "low" }, { id: "medium" }, { id: "high" }] }),
    catalogEntry("openai", "gpt-5.4", { variants: [{ id: "low" }, { id: "medium" }, { id: "high" }] }),
  ])

  const plugin = await mock.start({
    routing: {
      models: {
        enabled: true,
        discover: true,
        profiles: {
          "antigravity-acp/gemini-3-pro": { tier: "balanced", coding: 0.88, reasoning: 0.88, speed: 0.65 },
          "openai/gpt-5.4": { tier: "balanced", coding: 0.88, reasoning: 0.88, speed: 0.65 },
        },
        stickiness: {
          enabled: true,
          switchThreshold: 0.15,
          cacheFriction: 0.2,
          acpSwitchPenalty: 0.15,
          contextReferenceTokens: 50_000,
        },
      },
    },
  })
  t.after(() => plugin.stop?.())

  // Turn 1: Pick ACP initially (85% with 10% reserve beats OpenAI 85% with 25% reserve)
  await plugin.prompt("Refactor src/parser.ts helper")
  assert.equal(mock.session.model.providerID, "antigravity-acp")
  assert.equal(mock.session.model.variant, "medium")

  // Turn 2: OpenAI quota goes to 95% and ACP drops to 65% with large active context (50k tokens).
  // Stickiness + cache friction + ACP handoff penalty must keep ACP!
  await mock.setQuota(
    defaultQuota({
      agy: [
        quotaRow("google-agy.gemini.five_hour", "5h", 65),
        quotaRow("google-agy.gemini.weekly", "Weekly", 65),
      ],
      openai: [
        quotaRow("openai.codex.five_hour", "5h", 95),
        quotaRow("openai.codex.weekly", "Weekly", 95),
      ],
    }),
  )
  mock.setSessionContext([
    { type: "assistant", tokens: { input: 45_000, output: 5_000, cache: { read: 0, write: 0 } } },
  ])
  await plugin.prompt("Investigate and audit across the codebase how src/parser.ts interacts with every caller")

  // Stays on ACP model, escalating only its reasoning variant (#medium -> #high)!
  assert.equal(mock.session.model.providerID, "antigravity-acp")
  assert.equal(mock.session.model.id, "gemini-3-pro")
  assert.equal(mock.session.model.variant, "high")
  const explain2 = plugin.explain()
  const openaiReport = explain2.candidates.find((c: any) => c.ref === "openai/gpt-5.4")
  assert.ok(openaiReport.scoreBreakdown.switchPenalty >= 0.49) // 0.15 base + 0.20 cache + 0.15 ACP

  // Turn 3: If ACP drops into reserve (5% <= 10% reserve), hard quota gate forces switch to OpenAI!
  await mock.setQuota(
    defaultQuota({
      agy: [
        quotaRow("google-agy.gemini.five_hour", "5h", 5),
        quotaRow("google-agy.gemini.weekly", "Weekly", 80),
      ],
      openai: [
        quotaRow("openai.codex.five_hour", "5h", 95),
        quotaRow("openai.codex.weekly", "Weekly", 95),
      ],
    }),
  )
  await plugin.prompt("Continue updating src/parser.ts")
  assert.equal(mock.session.model.providerID, "openai")
  assert.equal(mock.session.model.id, "gpt-5.4")
})

test("wildcard candidates, duplicate variant pins, stickiness opt-out, and external classifier opt-in work cleanly", async (t) => {
  const mock = createMockHost()
  t.after(() => mock.cleanup())
  let fetches = 0
  t.mock.method(globalThis, "fetch", async () => {
    fetches += 1
    throw new Error("no network")
  })

  mock.setModels([
    catalogEntry("openai", "gpt-5", { variants: [{ id: "low" }, { id: "high" }] }),
    catalogEntry("antigravity-acp", "gemini-3-flash", { variants: [{ id: "low" }, { id: "high" }] }),
    catalogEntry("github-copilot", "gpt-4.1", { variants: [{ id: "low" }] }),
  ])

  const plugin = await mock.start({
    decision: { enabled: true, requireAuth: false }, // External allowed for autoMode, but classifier stays local by default
    routing: {
      models: {
        enabled: true,
        candidates: ["openai/gpt-5#low", "openai/gpt-5#high", "antigravity-acp/*"],
        profiles: {
          "openai/gpt-5": { tier: "advanced", coding: 0.9, reasoning: 0.9, speed: 0.5 },
          "antigravity-acp/gemini-3-flash": { tier: "economy", coding: 0.7, speed: 0.9 },
        },
        stickiness: { enabled: false },
      },
    },
  })
  t.after(() => plugin.stop?.())

  // Deep task picks openai/gpt-5#high from the two explicit variant pins without calling fetch
  await plugin.prompt("Architect a distributed state machine and debug the deadlock across modules")
  assert.equal(mock.session.model.providerID, "openai")
  assert.equal(mock.session.model.id, "gpt-5")
  assert.equal(mock.session.model.variant, "high")
  assert.equal(fetches, 0)

  // With stickiness disabled, a simple typo task switches immediately to the fast ACP wildcard model
  await plugin.prompt("Fix the typo in README.md")
  assert.equal(mock.session.model.providerID, "antigravity-acp")
  assert.equal(mock.session.model.id, "gemini-3-flash")
})

