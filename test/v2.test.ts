import assert from "node:assert/strict"
import { EventEmitter, on } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { randomUUID } from "node:crypto"
import test from "node:test"
import type { Plugin } from "@opencode/plugin"
import type { ModelRef } from "../src/types.ts"
import { setupV2 } from "../src/v2.ts"

const AUTO = { providerID: "jev-model-router", id: "auto" }
const OPENAI = { providerID: "openai", id: "chatgpt", variant: "low" }
const ACP = { providerID: "antigravity-acp", id: "gemini" }
const COPILOT = { providerID: "github-copilot", id: "copilot-chat" }
const MANUAL = { providerID: "opencode", id: "manual" }

const OPTIONS = {
  routing: { models: { enabled: true, candidates: ["openai/chatgpt#low", "antigravity-acp/gemini", "github-copilot/copilot-chat"] } },
}

function quotaRow(id: string, window: string, percentRemaining = 90) {
  const duration = window === "5h" ? 300 : window === "Weekly" ? 10_080 : 43_200
  return {
    id,
    name: id,
    resultType: "quota",
    acquisitionMethod: "local_cli",
    ownership: "maintained",
    authority: "provider_reported",
    window,
    windowDurationMinutes: duration,
    resetAt: Math.floor(Date.now() / 1000) + duration * 60,
    renderType: "percent",
    percentRemaining,
  }
}

function defaultQuotaExport() {
  const fetchedAt = Math.floor(Date.now() / 1000)
  const ok = (entries: unknown[]) => ({ status: "ok", fetchedAt, entries })
  return {
    version: 3,
    exportedAt: fetchedAt,
    fromCache: true,
    cacheAgeSeconds: 0,
    providers: {
      openai: ok([
        quotaRow("openai.codex.five_hour", "5h", 95),
        quotaRow("openai.codex.weekly", "Weekly", 95),
      ]),
      "google-agy": ok([
        quotaRow("google-agy.gemini.five_hour", "5h", 75),
        quotaRow("google-agy.gemini.weekly", "Weekly", 75),
        quotaRow("google-agy.claude_gpt.five_hour", "5h", 75),
        quotaRow("google-agy.claude_gpt.weekly", "Weekly", 75),
      ]),
      copilot: ok([quotaRow("copilot.allowance", "Monthly", 55)]),
    },
  }
}

function catalogModel(ref: ModelRef, overrides: Record<string, unknown> = {}) {
  return {
    id: ref.id,
    modelID: `${ref.id}-wire-id`,
    providerID: ref.providerID,
    enabled: true,
    status: "active",
    type: "chat",
    ...(ref.providerID === ACP.providerID ? { package: "aisdk:antigravity-acp" } : {}),
    variants: ref.variant ? [{ id: ref.variant }] : [],
    ...overrides,
  }
}

function host(initial: ModelRef = AUTO) {
  const events = new EventEmitter()
  const storage = new Map<string, unknown>()
  const connections = new Map<string, unknown>([
    ["openai", { type: "credential", id: "openai-login", method: "oauth" }],
    ["github-copilot", { type: "credential", id: "copilot-login", method: "oauth" }],
  ])
  const connectionReads: string[] = []
  const switches: Array<{ sessionID: string; model: ModelRef }> = []
  const history: unknown[] = []
  let quotaDirectory: string | undefined
  let quotaExport: unknown = defaultQuotaExport()
  const session: { id: string; model: ModelRef; parentID?: string; time: { updated: number } } = {
    id: "ses_1",
    model: initial,
    time: { updated: 1 },
  }
  let models = [catalogModel(OPENAI), catalogModel(ACP), catalogModel(COPILOT), catalogModel(MANUAL)]
  let readCatalog = async () => ({ data: models })
  let switchError: Error | undefined

  function pick(model: ModelRef) {
    const previous = session.model
    if (previous.providerID === model.providerID && previous.id === model.id &&
        (previous.variant ?? "default") === (model.variant ?? "default")) return
    session.model = model
    session.time.updated++
    events.emit("event", {
      type: "session.model.selected",
      created: session.time.updated,
      data: { sessionID: session.id, model, previous },
    })
  }

  async function start(options: unknown = OPTIONS) {
    quotaDirectory ??= await mkdtemp(join(tmpdir(), "classifier-quota-phase2-"))
    const quotaPath = join(quotaDirectory, "quota-export.json")
    await writeFile(quotaPath, JSON.stringify(quotaExport), "utf8")
    const effectiveOptions = structuredClone(options) as Record<string, any>
    effectiveOptions.routing ??= {}
    effectiveOptions.routing.models ??= {}
    effectiveOptions.routing.models.referenceCatalog ??= join(quotaDirectory, "missing-models.json")
    effectiveOptions.routing.models.quota = {
      ...effectiveOptions.routing.models.quota,
      exportPath: quotaPath,
    }
    const hooks = new Map<string, Array<(event: any) => Promise<void>>>()
    const commands = new Map<string, (event: { sessionID: string }) => Promise<void>>()
    const providers: any[] = []
    const agentSwitches: unknown[] = []
    const permissionHooks: Array<(event: any) => Promise<void>> = []
    const ctx = {
      options,
      storage: {
        get: async (key: string) => structuredClone(storage.get(key)),
        set: async (key: string, value: unknown) => { storage.set(key, structuredClone(value)) },
        remove: async (key: string) => { storage.delete(key) },
      },
      provider: {
        async transform(callback: (editor: any) => void) {
          callback({ get: () => undefined, add: (value: unknown) => providers.push(value) })
        },
      },
      command: {
        async transform(callback: (editor: any) => void) {
          callback({
            add: ({ name, execute }: { name: string; execute: (event: { sessionID: string }) => Promise<void> }) =>
              commands.set(name, execute),
          })
        },
      },
      permission: {
        async hook(_name: string, callback: (event: any) => Promise<void>) {
          permissionHooks.push(callback)
        },
      },
      session: {
        async hook(name: string, callback: (event: any) => Promise<void>) {
          hooks.set(name, [...(hooks.get(name) ?? []), callback])
        },
        get: async () => structuredClone(session),
        async switchModel(input: { sessionID: string; model: ModelRef }) {
          if (switchError) throw switchError
          switches.push(input)
          pick(input.model)
        },
        async switchAgent(input: unknown) { agentSwitches.push(input) },
      },
      model: { list: () => readCatalog() },
      integration: {
        connection: {
          async active(id: string) {
            connectionReads.push(id)
            return connections.get(id)
          },
          resolve: () => assert.fail("routing must not read credentials"),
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
    const stop = await setupV2({ ...ctx, options: effectiveOptions } as unknown as Plugin.Context)
    return {
      hooks,
      commands,
      providers,
      agentSwitches,
      permissionHooks,
      stop,
      async prompt(text = "Continue") {
        const input = { sessionID: session.id, prompt: { text }, delivery: "steer" }
        for (const callback of hooks.get("prompt") ?? []) await callback(input)
        history.push({ ...input, model: session.model })
      },
    }
  }

  return {
    start, session, pick, history, switches, connections, connectionReads, storage, events,
    setCatalog: (updated: typeof models) => { models = updated },
    setCatalogReader: (read: typeof readCatalog) => { readCatalog = read },
    setQuotaExport: async (value: unknown) => {
      quotaExport = value
      if (!quotaDirectory) quotaDirectory = await mkdtemp(join(tmpdir(), "classifier-quota-phase2-"))
      await writeFile(join(quotaDirectory, "quota-export.json"), JSON.stringify(quotaExport), "utf8")
    },
    cleanup: async () => {
      if (quotaDirectory) await rm(quotaDirectory, { recursive: true, force: true })
    },
    rejectSwitch: (error: Error) => { switchError = error },
  }
}

test("Auto runs alone, makes no classifier requests, and leaves the prompt untouched", async (t) => {
  const mock = host()
  t.after(() => mock.cleanup())
  let fetches = 0
  t.mock.method(globalThis, "fetch", async () => {
    fetches++
    throw new Error("unexpected fetch")
  })
  const plugin = await mock.start({
    ...OPTIONS,
    autoMode: { enabled: true },
    context: { toolOutput: { enabled: true }, capabilities: { enabled: true } },
    routing: { ...OPTIONS.routing, agents: { enabled: true } },
  })
  t.after(() => plugin.stop?.())

  assert.equal(plugin.providers[0].info.activation, "enabled")
  assert.equal(plugin.providers[0].info.id, AUTO.providerID)
  assert.equal(plugin.providers[0].info.settings, undefined)
  assert.equal(plugin.providers[0].models[0].name, "Auto")
  assert.equal(plugin.providers[0].models[0].id, AUTO.id)
  assert.deepEqual([...plugin.hooks.keys()], ["prompt", "context", "compaction", "generate", "title", "retry"])
  assert.deepEqual(plugin.permissionHooks, [])
  await plugin.prompt("Preserve this text")
  assert.deepEqual(mock.switches, [{ sessionID: "ses_1", model: OPENAI }])
  assert.deepEqual(mock.history, [
    { sessionID: "ses_1", delivery: "steer", prompt: { text: "Preserve this text" }, model: OPENAI },
  ])
  assert.equal(fetches, 0)
})

test("Auto retains its model through a reload and switches providers within the same history", async (t) => {
  const mock = host()
  t.after(() => mock.cleanup())
  const first = await mock.start()
  await first.prompt("First turn")
  first.stop?.()

  const plugin = await mock.start()
  t.after(() => plugin.stop?.())
  await plugin.prompt("Follow-up")
  assert.deepEqual(mock.switches.map(({ model }) => model), [OPENAI])

  mock.setCatalog([catalogModel(ACP), catalogModel(COPILOT)])
  await plugin.prompt("Switch to ACP")
  mock.setCatalog([catalogModel(OPENAI), catalogModel(ACP), catalogModel(COPILOT)])
  await plugin.prompt("Keep ACP")
  mock.setCatalog([catalogModel(COPILOT)])
  await plugin.prompt("Switch to Copilot")

  assert.deepEqual(mock.switches.map(({ model }) => model), [OPENAI, ACP, COPILOT])
  assert.deepEqual(mock.history.map((turn: any) => turn.sessionID), Array(5).fill("ses_1"))
  assert.deepEqual(mock.history.map((turn: any) => turn.model), [OPENAI, OPENAI, ACP, ACP, COPILOT])
  assert.ok(!mock.connectionReads.includes("antigravity-acp"))
  assert.ok(mock.connectionReads.includes("openai"))
  assert.ok(mock.connectionReads.includes("github-copilot"))
})

test("an explicit variant change after unload wins over persisted Auto", async (t) => {
  const mock = host()
  t.after(() => mock.cleanup())
  const first = await mock.start()
  await first.prompt()
  first.stop?.()
  const manual = { ...OPENAI, variant: "high" }
  mock.pick(manual)
  const plugin = await mock.start()
  t.after(() => plugin.stop?.())
  await plugin.prompt()
  assert.deepEqual(mock.session.model, manual)
  assert.equal(mock.storage.size, 0)

  mock.pick(AUTO)
  await plugin.prompt()
  assert.deepEqual(mock.session.model, OPENAI)
})

test("selecting away from a routed model and back disables Auto", async (t) => {
  const mock = host()
  t.after(() => mock.cleanup())
  const plugin = await mock.start()
  t.after(() => plugin.stop?.())
  await plugin.prompt()
  mock.pick(MANUAL)
  mock.pick(OPENAI)
  await new Promise<void>((resolve) => setImmediate(resolve))
  mock.setCatalog([catalogModel(ACP)])
  await plugin.prompt()
  assert.equal(mock.switches.length, 1)
  assert.equal(mock.storage.size, 0)
})

test("/auto-off keeps the exact currently routed model and persists manual mode", async (t) => {
  const mock = host()
  t.after(() => mock.cleanup())
  const first = await mock.start()
  await first.prompt()
  mock.pick(OPENAI) // Same native selection is a no-op.
  await first.commands.get("auto-off")!({ sessionID: "ses_1" })
  first.stop?.()
  const plugin = await mock.start()
  t.after(() => plugin.stop?.())
  mock.setCatalog([catalogModel(ACP)])
  await plugin.prompt()
  assert.deepEqual(mock.session.model, OPENAI)
  assert.equal(mock.switches.length, 1)
})

test("a manual selection made during discovery wins", async (t) => {
  const mock = host()
  t.after(() => mock.cleanup())
  const plugin = await mock.start()
  t.after(() => plugin.stop?.())
  mock.setCatalogReader(async () => {
    mock.pick(MANUAL)
    return { data: [catalogModel(OPENAI)] }
  })
  await plugin.prompt()
  assert.deepEqual(mock.switches, [])
  assert.deepEqual(mock.session.model, MANUAL)
  assert.equal(mock.storage.size, 0)
})

test("manual sessions and child sessions never enter the Auto candidate scan", async (t) => {
  const mock = host(MANUAL)
  t.after(() => mock.cleanup())
  const plugin = await mock.start()
  t.after(() => plugin.stop?.())
  mock.setCatalogReader(async () => assert.fail("unexpected catalog read"))
  await plugin.prompt()
  mock.session.parentID = "ses_parent"
  mock.pick(AUTO)
  await plugin.prompt()
  assert.deepEqual(mock.switches, [])
  assert.equal(mock.storage.size, 0)
})

test("concurrent admissions for one Auto session do not repeat its switch", async (t) => {
  const mock = host()
  t.after(() => mock.cleanup())
  const plugin = await mock.start()
  t.after(() => plugin.stop?.())
  await Promise.all([plugin.prompt("first"), plugin.prompt("second")])
  assert.equal(mock.switches.length, 1)
  assert.equal(mock.history.length, 2)
})

test("invalid routes are skipped; the ACP model needs no OpenCode connection", async (t) => {
  const mock = host()
  t.after(() => mock.cleanup())
  mock.connections.set("openai", { type: "credential", id: "api-key", method: "key" })
  mock.setCatalog([catalogModel(OPENAI), catalogModel(ACP)])
  const plugin = await mock.start()
  t.after(() => plugin.stop?.())
  await plugin.prompt()
  assert.deepEqual(mock.session.model, ACP)
  assert.deepEqual(mock.connectionReads, ["openai"])
})

test("unavailable variants, disabled models, and an ACP lookalike cannot route", async (t) => {
  const mock = host()
  t.after(() => mock.cleanup())
  mock.setCatalog([
    catalogModel(OPENAI, { variants: [{ id: "high" }] }),
    catalogModel(ACP, { package: "openai-compatible" }),
    catalogModel(COPILOT, { enabled: false }),
  ])
  const plugin = await mock.start()
  t.after(() => plugin.stop?.())
  await assert.rejects(plugin.prompt(), /Auto has no eligible model/)
  assert.deepEqual(mock.history, [])
  assert.deepEqual(mock.switches, [])
  assert.equal(mock.storage.size, 0)
})

test("a failed native switch does not persist Auto ownership or submit a prompt", async (t) => {
  const mock = host()
  t.after(() => mock.cleanup())
  mock.rejectSwitch(new Error("host refused the switch"))
  const plugin = await mock.start()
  t.after(() => plugin.stop?.())
  await assert.rejects(plugin.prompt(), /host refused the switch/)
  assert.equal(mock.storage.size, 0)
  assert.deepEqual(mock.history, [])
  assert.deepEqual(mock.session.model, AUTO)
})

test("deleting an Auto session removes its persisted route", async (t) => {
  const mock = host()
  t.after(() => mock.cleanup())
  const plugin = await mock.start()
  t.after(() => plugin.stop?.())
  await plugin.prompt()
  assert.equal(mock.storage.size, 1)
  mock.events.emit("event", { type: "session.deleted", data: { sessionID: mock.session.id } })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(mock.storage.size, 0)
})

test("Auto rejects metered and recursive candidates", async (t) => {
  for (const candidate of ["openrouter/example", "jev-model-router/auto"]) {
    const mock = host()
    t.after(() => mock.cleanup())
    await assert.rejects(
      mock.start({ routing: { models: { candidates: [candidate] } } }),
      /Auto routing does not support/,
    )
  }
})

test("without a configured pool, V2 defaults register no features", async (t) => {
  const mock = host()
  t.after(() => mock.cleanup())
  const plugin = await mock.start({})
  t.after(() => plugin.stop?.())
  assert.deepEqual(plugin.providers, [])
  assert.equal(plugin.hooks.size, 0)
  assert.deepEqual(plugin.permissionHooks, [])
})

test("Auto skips exhausted quota and still uses another provider in the same session", async (t) => {
  const mock = host()
  t.after(() => mock.cleanup())
  const plugin = await mock.start()
  t.after(() => plugin.stop?.())
  const data = defaultQuotaExport() as any
  data.providers.openai.entries[0].percentRemaining = 0
  await mock.setQuotaExport(data)
  await plugin.prompt("route around exhausted five-hour window")
  assert.deepEqual(mock.switches, [{ sessionID: "ses_1", model: ACP }])
  assert.deepEqual(mock.history.map((turn: any) => turn.model), [ACP])
  assert.deepEqual(mock.connectionReads, ["github-copilot"])
})

test("Auto skips unknown, unavailable, and stale quota instead of treating it as unlimited", async (t) => {
  for (const status of ["unavailable", "stale"]) {
    const mock = host()
    t.after(() => mock.cleanup())
    const plugin = await mock.start({
      routing: { models: { enabled: true, candidates: ["openai/chatgpt#low"] } },
    })
    t.after(() => plugin.stop?.())
    const data = defaultQuotaExport() as any
    data.providers.openai = status === "unavailable"
      ? { status: "unavailable" }
      : { ...data.providers.openai, fetchedAt: Math.floor(Date.now() / 1000) - 10_000 }
    await mock.setQuotaExport(data)
    await assert.rejects(plugin.prompt(), /OpenCode Quota export/)
    assert.deepEqual(mock.switches, [])
    assert.deepEqual(mock.history, [])
  }
})

test("an explicitly unlimited quota is usable, but disabled quota gating fails closed", async (t) => {
  const mock = host()
  t.after(() => mock.cleanup())
  const plugin = await mock.start({
    routing: { models: { enabled: true, candidates: ["github-copilot/copilot-chat"] } },
  })
  t.after(() => plugin.stop?.())
  const data = defaultQuotaExport() as any
  data.providers.copilot.entries = [{
    id: "copilot.allowance",
    name: "Copilot Unlimited",
    resultType: "quota",
    acquisitionMethod: "remote_api",
    ownership: "maintained",
    authority: "provider_reported",
    renderType: "value",
    value: "Unlimited",
  }]
  await mock.setQuotaExport(data)
  await plugin.prompt("explicit unlimited quota")
  assert.deepEqual(mock.session.model, COPILOT)

  const noQuota = host()
  t.after(() => noQuota.cleanup())
  const disabled = await noQuota.start({
    routing: { models: { enabled: true, candidates: ["openai/chatgpt#low"], quota: { enabled: false } } },
  })
  t.after(() => disabled.stop?.())
  await assert.rejects(disabled.prompt(), /OpenCode Quota export/)
  assert.deepEqual(noQuota.switches, [])
})

test("manual model selection remains usable when the Quota export is unreadable", async (t) => {
  const mock = host(MANUAL)
  t.after(() => mock.cleanup())
  const plugin = await mock.start()
  t.after(() => plugin.stop?.())
  await mock.setQuotaExport({ version: 1 })
  await plugin.prompt("manual path")
  assert.deepEqual(mock.session.model, MANUAL)
  assert.deepEqual(mock.switches, [])
})

test("explicit V2 permission automation preserves host decisions without calling Jev", async (t) => {
  const mock = host(MANUAL)
  t.after(() => mock.cleanup())
  const plugin = await mock.start({ decision: { enabled: true, requireAuth: false }, autoMode: { enabled: true } })
  t.after(() => plugin.stop?.())
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("already-decided permissions must not be classified"))
  for (const effect of ["allow", "deny"] as const) {
    const event = { action: "bash", resources: ["git status"], effect }
    await plugin.permissionHooks[0]!(event)
    assert.equal(event.effect, effect)
  }
  assert.equal(fetch.mock.callCount(), 0)
  assert.deepEqual(plugin.providers, [])
})

test("explicit V2 permission automation caches a safe decision", async (t) => {
  const mock = host(MANUAL)
  t.after(() => mock.cleanup())
  const plugin = await mock.start({ decision: { enabled: true, requireAuth: false }, autoMode: { enabled: true } })
  t.after(() => plugin.stop?.())
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const questions = Object.keys(JSON.parse(String(init.body)).questions)
    return Response.json({ answers: Object.fromEntries(questions.map((key) => [key, {
      type: "noul", noul: key === "read_only" ? 0.99 : 0.01,
    }])) })
  })
  const permission = { action: "bash", resources: ["git status"], effect: "ask" }
  await plugin.permissionHooks[0]!(permission)
  assert.equal(permission.effect, "allow")
  const cached = { ...permission, effect: "ask" }
  await plugin.permissionHooks[0]!(cached)
  assert.equal(cached.effect, "allow")
  assert.equal(fetch.mock.callCount(), 1)
})

test("explicit V2 permission automation leaves risky actions for human approval", async (t) => {
  const mock = host(MANUAL)
  t.after(() => mock.cleanup())
  const plugin = await mock.start({ decision: { enabled: true, requireAuth: false }, autoMode: { enabled: true } })
  t.after(() => plugin.stop?.())
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const questions = Object.keys(JSON.parse(String(init.body)).questions)
    return Response.json({ answers: Object.fromEntries(questions.map((key) => [key, {
      type: "noul", noul: key === "destructive" ? 0.95 : 0.01,
    }])) })
  })
  const permission: { action: string; resources: string[]; effect: "ask"; message?: string } = {
    action: "bash", resources: ["remove deployment data"], effect: "ask",
  }
  await plugin.permissionHooks[0]!(permission)
  assert.equal(permission.effect, "ask")
  assert.match(String(permission.message), /risk|approval/i)
})

test("explicit V2 permission automation keeps host asks unchanged when Jev fails", async (t) => {
  const mock = host(MANUAL)
  t.after(() => mock.cleanup())
  const plugin = await mock.start({ decision: { enabled: true, requireAuth: false }, autoMode: { enabled: true } })
  t.after(() => plugin.stop?.())
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("failed", { status: 500 }))
  const permission: { action: string; resources: string[]; effect: "ask"; message?: string } = {
    action: "bash", resources: ["git status"], effect: "ask",
  }
  await plugin.permissionHooks[0]!(permission)
  assert.equal(permission.effect, "ask")
  assert.equal(permission.message, undefined)
  assert.equal(fetch.mock.callCount(), 2)
})

test("optional V2 capability filtering stays off until explicitly enabled", async (t) => {
  const mock = host(MANUAL)
  t.after(() => mock.cleanup())
  const plugin = await mock.start({
    decision: { enabled: true, requireAuth: false },
    routing: { models: { enabled: false } },
    context: { enabled: true, capabilities: { enabled: true } },
  })
  t.after(() => plugin.stop?.())
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    const answers = Object.fromEntries((body.state.candidates as Array<{ name: string }>).map((item, index) => [
      `item_${index}`,
      { type: "noul", noul: item.name === "pdf" ? 0.9 : 0.01 },
    ]))
    return Response.json({ answers })
  })
  await plugin.prompt("fill the PDF form")
  const event = {
    sessionID: "ses_1",
    agent: "build",
    model: MANUAL,
    system: [{ type: "text", text: [
      "# Code Mode", "## Available tools", "- opencode (1 tool)",
      "  - tools.opencode.session_rename({ title: string }): Promise<string>",
      "<available_skills>",
      "  <skill>",
      "    <id>pdf</id>",
      "    <description>Read PDF files.</description>",
      "  </skill>",
      "  <skill>",
      "    <id>docx</id>",
      "    <description>Create Word files.</description>",
      "  </skill>",
      "</available_skills>",
    ].join("\n") }],
    messages: [],
    tools: {},
  }
  for (const callback of plugin.hooks.get("context") ?? []) await callback(event)
  assert.match(event.system[0]!.text, /<id>pdf<\/id>/)
  assert.doesNotMatch(event.system[0]!.text, /<id>docx<\/id>/)
  assert.match(event.system[0]!.text, /tools\.opencode\.session_rename/)
})

test("optional V2 agent routing remains independent and opt-in", async (t) => {
  const mock = host(MANUAL)
  t.after(() => mock.cleanup())
  const plugin = await mock.start({
    decision: { enabled: true, requireAuth: false },
    routing: { models: { enabled: false }, agents: { enabled: true, byDomain: { backend: "backend" } } },
  })
  t.after(() => plugin.stop?.())
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const questions = JSON.parse(String(init.body)).questions as Record<string, { type: string }>
    return Response.json({ answers: Object.fromEntries(Object.entries(questions).map(([key, spec]) => [
      key,
      spec.type === "choice"
        ? { type: "choice", choice: key === "domain" ? "backend" : "normal", confidence: 0.99, probabilities: { [key === "domain" ? "backend" : "normal"]: 0.99 } }
        : { type: "noul", noul: 0.01 },
    ])) })
  })
  await plugin.prompt("Update the API handler")
  assert.deepEqual(plugin.agentSwitches, [{ sessionID: "ses_1", agent: "backend" }])
  assert.deepEqual(mock.switches, [])
})
