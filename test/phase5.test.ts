import assert from "node:assert/strict"
import { EventEmitter, on } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { Plugin } from "@opencode/plugin"
import { resolveOptions } from "../src/config.ts"
import { isPotentiallyBillable } from "../src/routing/authorization.ts"
import type { ModelRef } from "../src/types.ts"
import { setupV2 } from "../src/v2.ts"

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

function createPhase5Host(initial: ModelRef = AUTO, opts: { withForm?: boolean; withPromptApi?: boolean } = { withForm: true, withPromptApi: true }) {
  const events = new EventEmitter()
  const storage = new Map<string, unknown>()
  const connections = new Map<string, unknown>([
    ["openai", { type: "credential", id: "openai-login", method: "oauth" }],
    ["github-copilot", { type: "credential", id: "copilot-login", method: "oauth" }],
    ["openrouter", { type: "credential", id: "or-key", method: "key" }],
  ])
  const session: { id: string; model: ModelRef; time: { updated: number } } = {
    id: "ses_p5",
    model: initial,
    time: { updated: 1 },
  }
  const switches: Array<{ sessionID: string; model: ModelRef }> = []
  const waits: string[] = []
  const postedPrompts: Array<{
    sessionID: string
    text: string
    metadata?: Record<string, unknown>
    delivery?: string
    resume?: boolean
  }> = []
  const synthetics: Array<{ sessionID: string; text: string; description?: string | null; resume?: boolean | null }> = []
  const formsCreated: Array<{ title: string; fields: Array<{ key: string; default?: unknown; description?: string }> }> = []
  let models: ReturnType<typeof catalogEntry>[] = []
  let quotaDoc: unknown = defaultQuotaExport()
  let quotaDir: string | undefined
  let nextFormAction: ((formID: string, sessionID: string) => void) | undefined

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
    quotaDir ??= await mkdtemp(join(tmpdir(), "classifier-phase5-"))
    const quotaPath = join(quotaDir, "quota-export.json")
    await writeFile(quotaPath, JSON.stringify(quotaDoc), "utf8")
    const effective = structuredClone(options)
    effective.routing ??= {}
    effective.routing.models ??= {}
    effective.routing.models.referenceCatalog ??= join(quotaDir, "missing-models.json")
    effective.routing.models.quota = { ...effective.routing.models.quota, exportPath: quotaPath }

    const hooks = new Map<string, Array<(event: any) => Promise<void>>>()
    const commands = new Map<string, (input: any) => Promise<void>>()
    const ctx: Record<string, unknown> = {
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
          callback({
            add: ({ name, execute }: { name: string; execute: (input: any) => Promise<void> }) =>
              commands.set(name, execute),
          })
        },
      },
      permission: { async hook() {} },
      session: {
        async hook(name: string, callback: (event: any) => Promise<void>) {
          hooks.set(name, [...(hooks.get(name) ?? []), callback])
        },
        get: async () => structuredClone(session),
        context: async () => [],
        wait: async ({ sessionID }: { sessionID: string }) => {
          waits.push(sessionID)
        },
        ...(opts.withPromptApi === false
          ? {}
          : {
              prompt: async (input: {
                sessionID: string
                text: string
                metadata?: Record<string, unknown>
                delivery?: string
                resume?: boolean
              }) => {
                postedPrompts.push(input)
                // OpenCode 2.5.1 fires `session.hook("prompt")` synchronously inside SessionPrompt.prepare.
                const promptEvent = {
                  sessionID: input.sessionID,
                  messageID: `msg_diag_${postedPrompts.length}`,
                  prompt: { text: input.text },
                  metadata: input.metadata,
                  delivery: input.delivery ?? "steer",
                }
                for (const cb of hooks.get("prompt") ?? []) await cb(promptEvent)
                return { id: promptEvent.messageID }
              },
            }),
        synthetic: async (input: { sessionID: string; text: string; description?: string | null; resume?: boolean | null }) => {
          synthetics.push(input)
          return { id: "syn_1" }
        },
        ...(opts.withForm === false
          ? {}
          : {
              form: {
                create: async (input: { sessionID: string; title: string; fields: any[] }) => {
                  const formID = `form_${formsCreated.length + 1}`
                  formsCreated.push({ title: input.title, fields: input.fields })
                  const action = nextFormAction
                  if (action) queueMicrotask(() => action(formID, input.sessionID))
                  return { id: formID, sessionID: input.sessionID, title: input.title, fields: input.fields }
                },
              },
            }),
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
      commands,
      hooks,
      async prompt(text: string) {
        const input = { sessionID: session.id, messageID: "msg_1", prompt: { text }, delivery: "steer" }
        for (const cb of hooks.get("prompt") ?? []) await cb(input)
      },
      async runHook(name: string, event: any) {
        for (const cb of hooks.get(name) ?? []) await cb(event)
      },
      async command(name: string, text = "") {
        await commands.get(name)!({ sessionID: session.id, prompt: { text }, delivery: "steer" })
      },
    }
  }

  return {
    start,
    session,
    switches,
    waits,
    postedPrompts,
    synthetics,
    formsCreated,
    connections,
    storage,
    events,
    setFormReply: (approve: boolean) => {
      nextFormAction = (id, sessionID) =>
        events.emit("event", { type: "form.replied", data: { id, sessionID, answer: { approve } } })
    },
    setFormCancel: () => {
      nextFormAction = (id, sessionID) =>
        events.emit("event", { type: "form.cancelled", data: { id, sessionID } })
    },
    clearFormAction: () => {
      nextFormAction = undefined
    },
    setModels: (next: ReturnType<typeof catalogEntry>[]) => { models = next },
    setQuota: async (next: unknown) => {
      quotaDoc = next
      if (!quotaDir) quotaDir = await mkdtemp(join(tmpdir(), "classifier-phase5-"))
      await writeFile(join(quotaDir, "quota-export.json"), JSON.stringify(quotaDoc), "utf8")
    },
    cleanup: async () => {
      if (quotaDir) await rm(quotaDir, { recursive: true, force: true })
    },
  }
}

test("mandatory spending authorization prevents metered inference without explicit single-request approval", async (t) => {
  assert.equal(isPotentiallyBillable({ verifiedSubscription: true, verifiedFree: false }), false)
  assert.equal(isPotentiallyBillable({ verifiedSubscription: false, verifiedFree: true }), false)
  assert.equal(isPotentiallyBillable({ verifiedSubscription: false, verifiedFree: false }), true)

  const nowSec = Math.floor(Date.now() / 1000)
  const quotaWithOpenRouter = defaultQuotaExport({
    openai: { status: "ok", fetchedAt: nowSec, entries: [quotaRow("openai.codex.five_hour", "5h", 0)] },
    openrouter: {
      status: "ok",
      fetchedAt: nowSec,
      entries: [{ id: "openrouter.credits", resultType: "balance", renderType: "value", value: "$10.00" }],
    },
  })

  // 1. Even with OpenRouter enabled + spending budget configured, if form API is unavailable, fail closed!
  const noFormHost = createPhase5Host(AUTO, { withForm: false })
  t.after(() => noFormHost.cleanup())
  await noFormHost.setQuota(quotaWithOpenRouter)
  noFormHost.setModels([
    catalogEntry("openai", "gpt-5.4"),
    catalogEntry("openrouter", "anthropic/claude-sonnet-4", { cost: [{ input: 3, output: 15 }] }),
  ])
  const noFormPlugin = await noFormHost.start({
    routing: {
      models: {
        enabled: true,
        discover: true,
        fallback: { openrouter: { enabled: true } },
        spending: { enabled: true, maxSpendUsd: 10 },
      },
    },
  })
  t.after(() => noFormPlugin.stop?.())
  await assert.rejects(noFormPlugin.prompt("Refactor src/a.ts"), /Auto has no eligible model/)
  assert.deepEqual(noFormHost.switches, [])

  // 2. With form present, user sees provider, model, estimated cost, remaining budget, and fallback reason,
  //    default=false, declining/cancelling denies and releases reservation; approving allows ONE request only.
  const formHost = createPhase5Host(AUTO, { withForm: true })
  t.after(() => formHost.cleanup())
  await formHost.setQuota(quotaWithOpenRouter)
  formHost.setModels([
    catalogEntry("openai", "gpt-5.4"),
    catalogEntry("openrouter", "anthropic/claude-sonnet-4", { cost: [{ input: 3, output: 15 }] }),
  ])
  const plugin = await formHost.start({
    routing: {
      models: {
        enabled: true,
        discover: true,
        fallback: { openrouter: { enabled: true } },
        spending: { enabled: true, maxSpendUsd: 10 },
      },
    },
  })
  t.after(() => plugin.stop?.())

  // Decline explicitly (approve: false)
  formHost.setFormReply(false)
  await assert.rejects(plugin.prompt("Refactor src/a.ts"), /Auto has no eligible model/)
  assert.equal(formHost.formsCreated.length, 1)
  const formField = formHost.formsCreated[0]!.fields[0]!
  assert.equal(formField.default, false)
  assert.match(formField.description ?? "", /openrouter\/anthropic\/claude-sonnet-4/)
  assert.match(formField.description ?? "", /Estimated cost:/)
  assert.match(formField.description ?? "", /Remaining budget:/)
  assert.match(formField.description ?? "", /Reason for fallback:/)
  assert.deepEqual(formHost.switches, [])
  const afterDecline = formHost.storage.get("routing.spending.v1") as { reservations: unknown[] }
  assert.equal(afterDecline.reservations.length, 0)

  // Approve turn 1 explicitly -> switches once
  formHost.setFormReply(true)
  await plugin.prompt("Refactor src/a.ts")
  assert.equal(formHost.switches.length, 1)
  assert.equal(formHost.session.model.providerID, "openrouter")

  // Turn 2 must NOT silently reuse Turn 1's authorization; cancelling Turn 2 denies!
  formHost.setFormCancel()
  await assert.rejects(plugin.prompt("Next turn without re-approval"), /Auto has no eligible model/)
  assert.equal(formHost.formsCreated.length, 3)
  assert.equal(formHost.switches.length, 1)
})

test("non-OpenRouter API-key or unverified providers can never be dispatched automatically as subscriptions or free models", async (t) => {
  const host = createPhase5Host()
  t.after(() => host.cleanup())
  host.connections.set("openai", { type: "credential", id: "openai-api-key", method: "key" })
  host.connections.set("custom-paid", { type: "credential", id: "custom-key", method: "key" })
  host.setModels([
    catalogEntry("openai", "gpt-5.4", { cost: [{ input: 2.5, output: 10 }] }),
    catalogEntry("custom-paid", "paid-model", { cost: [] }),
  ])
  const plugin = await host.start({
    routing: {
      models: {
        enabled: true,
        discover: true,
        fallback: { free: { enabled: true } },
      },
    },
  })
  t.after(() => plugin.stop?.())
  await assert.rejects(plugin.prompt("Write code"), /Auto has no eligible model/)
  assert.deepEqual(host.switches, [])
})

test("diagnostic commands /auto-status, /router-explain, and /router-dry-run inspect without inference or side effects", async (t) => {
  const host = createPhase5Host()
  t.after(() => host.cleanup())
  let fetches = 0
  t.mock.method(globalThis, "fetch", async () => {
    fetches += 1
    throw new Error("unexpected fetch")
  })

  host.setModels([
    catalogEntry("openai", "gpt-5.4"),
    catalogEntry("antigravity-acp", "gemini-3-flash"),
    catalogEntry("opencode", "big-pickle", { cost: [{ input: 0, output: 0 }] }),
  ])

  const plugin = await host.start({
    routing: {
      models: {
        enabled: true,
        discover: true,
        fallback: { free: { enabled: true } },
        profiles: {
          "openai/gpt-5.4": { tier: "advanced", coding: 0.95, reasoning: 0.95, speed: 0.4 },
          "antigravity-acp/gemini-3-flash": { tier: "economy", coding: 0.72, speed: 0.95 },
        },
      },
    },
  })
  t.after(() => plugin.stop?.())

  // Dry-run BEFORE any prompt: must wait, post full report with steer+resume=false, never trigger Auto switch/storage/synthetics
  await plugin.command("router-dry-run", "Architect a distributed OAuth state machine across modules")
  assert.deepEqual(host.session.model, AUTO)
  assert.deepEqual(host.switches, [])
  assert.equal(host.storage.size, 0)
  assert.equal(host.synthetics.length, 0)
  assert.deepEqual(host.waits, ["ses_p5"])
  assert.equal(host.postedPrompts.length, 1)
  assert.equal(host.postedPrompts[0]!.delivery, "steer")
  assert.equal(host.postedPrompts[0]!.resume, false)
  assert.equal((host.postedPrompts[0]!.metadata as { modelRouterDiagnostic?: { command?: string } })?.modelRouterDiagnostic?.command, "router-dry-run")
  assert.match(host.postedPrompts[0]!.text, /^\[Model Router report\]\n/)
  assert.match(host.postedPrompts[0]!.text, /Dry Run/)
  assert.match(host.postedPrompts[0]!.text, /openai\/gpt-5\.4/)
  assert.match(host.postedPrompts[0]!.text, /\n\[End of Model Router report\]$/)

  // Run one real prompt with a sensitive dummy phrase and verify no raw prompt text leaks into storage
  await plugin.prompt("Fix typo in SECRET_TOKEN_PROMPT_TEXT README.md")
  assert.equal(host.switches.length, 1)
  const storedJson = JSON.stringify(host.storage.get("routing.auto.v1/ses_p5"))
  assert.equal(storedJson.includes("SECRET_TOKEN_PROMPT_TEXT"), false)

  // /auto-status and /router-explain wait then emit non-resuming steer prompt reports and perform zero switches/fetches
  await plugin.command("auto-status")
  await plugin.command("router-explain")
  assert.equal(host.synthetics.length, 0)
  assert.deepEqual(host.waits, ["ses_p5", "ses_p5", "ses_p5"])
  assert.equal(host.postedPrompts.length, 3)
  assert.equal(host.postedPrompts[1]!.delivery, "steer")
  assert.equal(host.postedPrompts[1]!.resume, false)
  assert.match(host.postedPrompts[1]!.text, /Auto Status/)
  assert.match(host.postedPrompts[1]!.text, /Auto Mode\*\*: auto/)
  assert.match(host.postedPrompts[1]!.text, /Candidates & Quota/)
  assert.equal(host.postedPrompts[2]!.delivery, "steer")
  assert.equal(host.postedPrompts[2]!.resume, false)
  assert.match(host.postedPrompts[2]!.text, /Decision Explanation/)
  assert.match(host.postedPrompts[2]!.text, /Score Breakdown/)
  assert.equal(host.switches.length, 1)
  assert.equal(fetches, 0)

  // Verify model-request hooks strip diagnostic reports from context/compaction/generate/title without dropping real messages
  const statusReportText = host.postedPrompts[1]!.text
  const reportMsg = {
    role: "user",
    metadata: host.postedPrompts[1]!.metadata,
    content: [{ type: "text", text: statusReportText }],
  }
  const realUserMsg = { role: "user", content: [{ type: "text", text: "Explain the bug" }] }
  const assistantMsg = { role: "assistant", content: [{ type: "text", text: "Fixed it." }] }
  for (const hookName of ["context", "compaction", "generate"] as const) {
    const evt = { messages: [reportMsg, realUserMsg, assistantMsg] }
    await plugin.runHook(hookName, evt)
    assert.deepEqual(evt.messages, [realUserMsg, assistantMsg])
  }
  const checkpointEvt = {
    messages: [{
      role: "user",
      content: [{ type: "text", text: `[User]: Fix bug\n\n[User]: ${statusReportText}\n\n[Assistant]: Done` }],
    }],
  }
  await plugin.runHook("compaction", checkpointEvt)
  assert.equal(checkpointEvt.messages[0]!.content[0]!.text, "[User]: Fix bug\n\n[User]: \n\n[Assistant]: Done")

  const titleReportOnlyEvt: { messages: any[]; result?: string } = {
    messages: [{ role: "user", content: [{ type: "text", text: statusReportText }] }],
  }
  await plugin.runHook("title", titleReportOnlyEvt)
  assert.equal(titleReportOnlyEvt.result, "")

  const titleWithRealPromptEvt: { messages: any[]; result?: string } = {
    messages: [{ role: "user", content: [{ type: "text", text: `${statusReportText}\nFix bug` }] }],
  }
  await plugin.runHook("title", titleWithRealPromptEvt)
  assert.equal(titleWithRealPromptEvt.result, undefined)
  assert.equal(titleWithRealPromptEvt.messages[0]!.content[0]!.text, "\nFix bug")

  // Minimal host fallback when session.prompt is absent still falls back to synthetic
  const legacyHost = createPhase5Host(AUTO, { withForm: true, withPromptApi: false })
  t.after(() => legacyHost.cleanup())
  legacyHost.setModels([catalogEntry("openai", "gpt-5.4")])
  const legacyPlugin = await legacyHost.start({ routing: { models: { enabled: true, discover: true } } })
  t.after(() => legacyPlugin.stop?.())
  await legacyPlugin.command("auto-status")
  assert.equal(legacyHost.synthetics.length, 1)
  assert.equal(legacyHost.synthetics[0]!.resume, false)
})

test("all external classification, paid fallback, spending, and unrelated automations remain disabled by default", () => {
  const defaults = resolveOptions({}, "v2")
  assert.equal(defaults.decision.enabled, false)
  assert.equal(defaults.routing.models.classifier, "local")
  assert.equal(defaults.routing.models.fallback.free.enabled, false)
  assert.equal(defaults.routing.models.fallback.openrouter.enabled, false)
  assert.equal(defaults.routing.models.spending.enabled, false)
  assert.equal(defaults.routing.agents.enabled, false)
  assert.equal(defaults.autoMode.enabled, false)
  assert.equal(defaults.context.toolOutput.enabled, false)
  assert.equal(defaults.context.capabilities.enabled, false)
})
