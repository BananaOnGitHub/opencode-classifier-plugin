import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import test from "node:test"
import { defaultQuotaExportPath, quotaForModel, readQuotaExport } from "../src/quota/opencode-export.ts"
import type { QuotaExportOptions } from "../src/quota/opencode-export.ts"
import type { ModelRef } from "../src/types.ts"

const NOW = Date.parse("2026-12-10T12:00:00.000Z")
const NOW_SECONDS = NOW / 1000
const DEFAULTS: QuotaExportOptions = {
  maxAgeSeconds: 900,
  safetyMargin: 0.1,
  reserves: {},
  providers: {},
  aliases: {},
  now: NOW,
}
const OPENAI: ModelRef = { providerID: "openai", id: "chatgpt-model" }
const ACP_GEMINI: ModelRef = { providerID: "antigravity-acp", id: "gemini-3.8-pro" }
const ACP_CLAUDE: ModelRef = { providerID: "antigravity-acp", id: "claude-sonnet-5" }
const COPILOT: ModelRef = { providerID: "github-copilot", id: "gpt-6" }

function percentRow(
  id: string,
  percentRemaining: number,
  window: string,
  windowDurationMinutes: number,
  resetAt = NOW_SECONDS + windowDurationMinutes * 60,
) {
  return {
    id,
    name: id,
    resultType: "quota",
    acquisitionMethod: "local_cli",
    ownership: "maintained",
    authority: "provider_reported",
    renderType: "percent",
    percentRemaining,
    window,
    windowDurationMinutes,
    resetAt,
  }
}

function provider(entries: unknown[], options: Record<string, unknown> = {}) {
  return { status: "ok", fetchedAt: NOW_SECONDS - 10, entries, ...options }
}

function exportDoc(providers: Record<string, unknown>, options: Record<string, unknown> = {}) {
  return {
    version: 3,
    exportedAt: NOW_SECONDS,
    fromCache: true,
    cacheAgeSeconds: 10,
    providers,
    ...options,
  }
}

test("maps the installed Quota v3 schema and checks every OpenAI quota window", () => {
  const snapshot = quotaForModel(exportDoc({
    openai: provider([
      percentRow("openai.codex.five_hour", 78, "5h", 300),
      percentRow("openai.codex.weekly", 42, "Weekly", 10_080),
      percentRow("openai.code_review", 0, "Code Review", 0),
    ]),
  }), OPENAI, DEFAULTS)

  assert.equal(snapshot.exportProviderID, "openai")
  assert.equal(snapshot.status, "available")
  assert.equal(snapshot.remainingPercent, 42)
  assert.equal(snapshot.reservePercent, 25, "OpenAI/Codex quota is held to a larger proxy reserve")
  assert.deepEqual(snapshot.windows.map((window) => window.durationSeconds), [18_000, 604_800])
  assert.equal(snapshot.windows[0]?.resetsAt, new Date((NOW_SECONDS + 18_000) * 1000).toISOString())
})

test("normalizes runtime aliases to Quota provider IDs and accepts explicit mappings", () => {
  const data = exportDoc({ "google-agy": provider([
    percentRow("google-agy.gemini.five_hour", 80, "5h", 300),
  ]) })
  assert.equal(quotaForModel(data, ACP_GEMINI, DEFAULTS).status, "available")
  assert.equal(quotaForModel(data, { providerID: "agy-proxy", id: ACP_GEMINI.id }, {
    ...DEFAULTS,
    aliases: { "agy-proxy": "antigravity-acp" },
  }).exportProviderID, "google-agy")
  assert.equal(quotaForModel(exportDoc({ "my-quota": provider([
    percentRow("my-quota.weekly", 80, "Weekly", 10_080),
  ]) }), { providerID: "agy-proxy", id: ACP_GEMINI.id }, {
    ...DEFAULTS,
    providers: { "agy-proxy": "my-quota" },
  }).status, "available")
})

test("scopes Antigravity's shared Gemini and Claude/GPT windows to matching model families", () => {
  const data = exportDoc({ "google-agy": provider([
    percentRow("google-agy.gemini.five_hour", 0, "5h", 300),
    percentRow("google-agy.gemini.weekly", 0, "Weekly", 10_080),
    percentRow("google-agy.claude_gpt.five_hour", 80, "5h", 300),
    percentRow("google-agy.claude_gpt.weekly", 70, "Weekly", 10_080),
  ]) })
  assert.equal(quotaForModel(data, ACP_GEMINI, DEFAULTS).status, "exhausted")
  const claude = quotaForModel(data, ACP_CLAUDE, DEFAULTS)
  assert.equal(claude.status, "available")
  assert.equal(claude.remainingPercent, 70)
  assert.equal(claude.windows.length, 2)
})

test("all repeated account rows are conservatively combined as simultaneous limits", () => {
  const snapshot = quotaForModel(exportDoc({ copilot: provider([
    percentRow("copilot.allowance", 80, "Monthly", 43_200),
    { ...percentRow("copilot.allowance", 0, "Monthly", 43_200), account: "second" },
  ]) }), COPILOT, DEFAULTS)
  assert.equal(snapshot.status, "exhausted")
})

test("exhaustion takes precedence over a reserve; positive headroom at the reserve is held back", () => {
  const exhausted = quotaForModel(exportDoc({ copilot: provider([
    percentRow("copilot.allowance", -1, "Monthly", 43_200),
  ]) }), COPILOT, DEFAULTS)
  assert.equal(exhausted.status, "exhausted")
  assert.equal(exhausted.remainingPercent, null)

  const reserved = quotaForModel(exportDoc({ copilot: provider([
    percentRow("copilot.allowance", 20, "Monthly", 43_200),
  ]) }), COPILOT, { ...DEFAULTS, reserves: { copilot: 0.2 } })
  assert.equal(reserved.status, "reserved")
  assert.equal(reserved.remainingPercent, 20)
})

test("distinguishes explicit unlimited quota from missing or unrelated quota rows", () => {
  const unlimited = quotaForModel(exportDoc({ copilot: provider([{
    id: "copilot.allowance",
    name: "Copilot Unlimited",
    resultType: "quota",
    acquisitionMethod: "remote_api",
    ownership: "maintained",
    authority: "provider_reported",
    renderType: "value",
    value: "Unlimited",
  }]) }), COPILOT, DEFAULTS)
  assert.equal(unlimited.status, "unrestricted")

  const credits = quotaForModel(exportDoc({ openai: provider([{
    id: "openai.codex_credits",
    name: "Credits",
    resultType: "balance",
    renderType: "value",
    value: "Unlimited credits",
  }]) }), OPENAI, DEFAULTS)
  assert.equal(credits.status, "unknown", "an unlimited balance is not an unlimited inference quota")

  const noRows = quotaForModel(exportDoc({ copilot: provider([]) }), COPILOT, DEFAULTS)
  assert.equal(noRows.status, "unknown")
})

test("keeps unavailable, stale, provider-error, and partial readings distinct", () => {
  assert.equal(quotaForModel(exportDoc({}), COPILOT, DEFAULTS).status, "unavailable")
  assert.equal(quotaForModel(exportDoc({ copilot: { status: "unavailable" } }), COPILOT, DEFAULTS).status, "unavailable")
  assert.equal(quotaForModel(exportDoc({ copilot: { status: "error", fetchedAt: NOW_SECONDS - 1, error: "network" } }), COPILOT, DEFAULTS).status, "unknown")
  assert.equal(quotaForModel(exportDoc({ copilot: provider([
    percentRow("copilot.allowance", 90, "Monthly", 43_200),
  ], { status: "partial", errors: [{ label: "Copilot", message: "some account missing" }] }) }), COPILOT, DEFAULTS).status, "unknown")

  const staleProvider = quotaForModel(exportDoc({ copilot: provider([
    percentRow("copilot.allowance", 90, "Monthly", 43_200),
  ], { fetchedAt: NOW_SECONDS - 901 }) }), COPILOT, DEFAULTS)
  assert.equal(staleProvider.status, "stale")

  const staleReset = quotaForModel(exportDoc({ copilot: provider([
    percentRow("copilot.allowance", 90, "Monthly", 43_200, NOW_SECONDS - 1),
  ]) }), COPILOT, DEFAULTS)
  assert.equal(staleReset.status, "stale")
})

test("fresh provider rows are not made stale by another provider's older global cache age", () => {
  const snapshot = quotaForModel(exportDoc({ copilot: provider([
    percentRow("copilot.allowance", 90, "Monthly", 43_200),
  ]) }, { cacheAgeSeconds: 99_999 }), COPILOT, DEFAULTS)
  assert.equal(snapshot.status, "available")
})

test("discovers Quota's custom exportPath from JSONC settings without reading credentials", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "quota-export-path-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const configDir = join(root, "config")
  const exportPath = join(root, "custom", "quota.json")
  await mkdir(join(configDir, "opencode-quota"), { recursive: true })
  await mkdir(join(root, "custom"), { recursive: true })
  const customExport = exportDoc({ copilot: provider([percentRow("copilot.allowance", 73, "Monthly", 43_200)]) })
  await writeFile(exportPath, JSON.stringify(customExport), "utf8")
  await writeFile(
    join(configDir, "opencode-quota", "settings.jsonc"),
    `// Quota's existing file\n{ "system": { "exportPath": ${JSON.stringify(exportPath)}, "exportFile": true, }, }`,
    "utf8",
  )

  const actual = await readQuotaExport(undefined, {
    ...process.env,
    OPENCODE_CONFIG_DIR: configDir,
    XDG_CACHE_HOME: join(root, "cache"),
  })
  assert.deepEqual(actual, customExport)
})

test("uses XDG_CACHE_HOME's documented quota-export path when Quota has no custom path", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "quota-export-xdg-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cacheHome = join(root, "cache")
  const exportPath = defaultQuotaExportPath({ ...process.env, XDG_CACHE_HOME: cacheHome })
  const expected = exportDoc({ copilot: provider([percentRow("copilot.allowance", 73, "Monthly", 43_200)]) })
  await mkdir(join(cacheHome, "opencode"), { recursive: true })
  await writeFile(exportPath, JSON.stringify(expected), "utf8")

  const actual = await readQuotaExport(undefined, {
    ...process.env,
    OPENCODE_CONFIG_DIR: join(root, "no-quota-config"),
    XDG_CONFIG_HOME: join(root, "empty-config"),
    XDG_CACHE_HOME: cacheHome,
  })
  assert.deepEqual(actual, expected)
})

test("invalid versions and non-finite quota fields fail conservatively", () => {
  assert.equal(quotaForModel(exportDoc({ copilot: provider([]) }, { version: 2 }), COPILOT, DEFAULTS).status, "unavailable")
  assert.equal(quotaForModel(exportDoc({ copilot: provider([
    percentRow("copilot.allowance", Number.NaN, "Monthly", 43_200),
  ]) }), COPILOT, DEFAULTS).status, "unknown")
})
