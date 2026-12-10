import assert from "node:assert/strict"
import { EventEmitter, on } from "node:events"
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
    const stop = await setupV2(ctx as unknown as Plugin.Context)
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
    rejectSwitch: (error: Error) => { switchError = error },
  }
}

test("Auto runs alone, makes no classifier requests, and leaves the prompt untouched", async (t) => {
  const mock = host()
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
  assert.deepEqual([...plugin.hooks.keys()], ["prompt"])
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
  assert.deepEqual(mock.connectionReads, ["openai", "openai", "github-copilot"])
})

test("an explicit variant change after unload wins over persisted Auto", async (t) => {
  const mock = host()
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
  const plugin = await mock.start()
  t.after(() => plugin.stop?.())
  await Promise.all([plugin.prompt("first"), plugin.prompt("second")])
  assert.equal(mock.switches.length, 1)
  assert.equal(mock.history.length, 2)
})

test("invalid routes are skipped; the ACP model needs no OpenCode connection", async (t) => {
  const mock = host()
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
  const plugin = await mock.start()
  t.after(() => plugin.stop?.())
  await plugin.prompt()
  assert.equal(mock.storage.size, 1)
  mock.events.emit("event", { type: "session.deleted", data: { sessionID: mock.session.id } })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(mock.storage.size, 0)
})

test("Auto rejects metered and recursive candidates", async () => {
  for (const candidate of ["openrouter/example", "jev-model-router/auto"]) {
    await assert.rejects(
      host().start({ routing: { models: { candidates: [candidate] } } }),
      /Auto routing does not support/,
    )
  }
})

test("without a configured pool, V2 defaults register no features", async (t) => {
  const plugin = await host().start({})
  t.after(() => plugin.stop?.())
  assert.deepEqual(plugin.providers, [])
  assert.equal(plugin.hooks.size, 0)
  assert.deepEqual(plugin.permissionHooks, [])
})

test("explicitly enabled legacy V2 permission automation runs independently of Auto", async (t) => {
  const mock = host(MANUAL)
  const plugin = await mock.start({ decision: { enabled: true, requireAuth: false }, autoMode: { enabled: true } })
  t.after(() => plugin.stop?.())
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const questions = Object.keys(JSON.parse(String(init.body)).questions)
    return Response.json({
      answers: Object.fromEntries(questions.map((key) => [
        key, { type: "noul", noul: key === "read_only" ? 0.99 : 0.01 },
      ])),
    })
  })
  const permission = { action: "bash", resources: ["git status"], effect: "ask" }
  await plugin.permissionHooks[0]!(permission)
  assert.equal(permission.effect, "allow")
  await plugin.permissionHooks[0]!({ ...permission, effect: "ask" })
  assert.equal(fetch.mock.callCount(), 1)
  assert.deepEqual(plugin.providers, [])
})
