import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { parse as parseJsonc, type ParseError } from "jsonc-parser"
import type { ModelRef } from "../types.ts"

export type QuotaStatus = "available" | "unrestricted" | "reserved" | "exhausted" | "unknown" | "stale" | "unavailable"

export interface QuotaWindowSnapshot {
  readonly id: string
  readonly label: string
  readonly remainingPercent: number | null
  readonly resetsAt: string | null
  readonly durationSeconds: number | null
}

export interface ModelQuotaSnapshot {
  readonly providerID: string
  readonly exportProviderID: string
  readonly status: QuotaStatus
  readonly reason: string
  readonly remainingPercent: number | null
  readonly reservePercent: number
  readonly windows: readonly QuotaWindowSnapshot[]
  readonly fetchedAt: number | null
}

export interface QuotaExportOptions {
  readonly path?: string
  readonly maxAgeSeconds: number
  readonly safetyMargin: number
  readonly reserves: Readonly<Record<string, number>>
  readonly providers: Readonly<Record<string, string>>
  readonly aliases: Readonly<Record<string, string>>
  readonly now?: number
}

type Obj = Record<string, unknown>
type ExportWindow = {
  id: string
  label: string
  remainingPercent: number | null
  resetsAt: string | null
  durationSeconds: number | null
  family?: string
  unrestricted: boolean
}

const DEFAULT_EXPORT_IDS: Readonly<Record<string, string>> = {
  openai: "openai",
  "antigravity-acp": "google-agy",
  "google-agy": "google-agy",
  "opencode-agy-auth": "google-agy",
  "google-agy-auth": "google-agy",
  "google": "google-agy",
  copilot: "copilot",
  "github-copilot": "copilot",
  "github-copilot-chat": "copilot",
  "copilot-chat": "copilot",
  chatgpt: "openai",
  codex: "openai",
}

const WINDOW_SECONDS: Readonly<Record<string, number>> = {
  rpm: 60,
  hourly: 3600,
  hour: 3600,
  "5h": 18_000,
  "five hour": 18_000,
  session: 86_400,
  daily: 86_400,
  day: 86_400,
  "24h": 86_400,
  weekly: 604_800,
  week: 604_800,
  monthly: 2_592_000,
  month: 2_592_000,
  yearly: 31_536_000,
  year: 31_536_000,
}

export function defaultQuotaExportPath(env: NodeJS.ProcessEnv = process.env): string {
  const cacheHome = env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache")
  return join(cacheHome, "opencode", "quota-export.json")
}

export async function readQuotaExport(path: string | undefined, env: NodeJS.ProcessEnv = process.env): Promise<unknown> {
  const target = path?.trim() ? expandExportPath(path) : await configuredQuotaExportPath(env)
  const text = await readFile(target, "utf8")
  return JSON.parse(text) as unknown
}

/** Read only Quota's non-secret settings to discover its optional export path. */
async function configuredQuotaExportPath(env: NodeJS.ProcessEnv): Promise<string> {
  const configuredDir = env.OPENCODE_CONFIG_DIR?.trim()
  const configDir = configuredDir
    ? resolve(configuredDir)
    : join(env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"), "opencode")
  try {
    const text = await readFile(join(configDir, "opencode-quota", "settings.jsonc"), "utf8")
    const errors: ParseError[] = []
    const settings = asRecord(parseJsonc(text, errors, { allowTrailingComma: true }))
    const system = asRecord(settings?.system)
    const exportPath = typeof system?.exportPath === "string" ? system.exportPath.trim() : ""
    if (errors.length === 0 && exportPath) return expandExportPath(exportPath)
  } catch {
    // Missing or malformed optional settings use Quota's documented default path.
  }
  return defaultQuotaExportPath(env)
}

export function quotaForModel(
  raw: unknown,
  model: ModelRef,
  options: QuotaExportOptions,
): ModelQuotaSnapshot {
  const exportProviderID = exportProviderFor(model.providerID, options)
  const reservePercent = Math.round(100 * reserveFor(model.providerID, exportProviderID, options))
  const unavailable = (status: QuotaStatus, reason: string, fetchedAt: number | null = null): ModelQuotaSnapshot => ({
    providerID: model.providerID,
    exportProviderID,
    status,
    reason,
    remainingPercent: null,
    reservePercent,
    windows: [],
    fetchedAt,
  })

  const root = asRecord(raw)
  if (!root || root.version !== 3 || finite(root.exportedAt) === undefined || finite(root.cacheAgeSeconds) === undefined || !asRecord(root.providers)) {
    return unavailable("unavailable", "quota export missing or invalid (expected schema v3)")
  }
  const now = options.now ?? Date.now()
  const providers = root.providers as Obj
  const provider = asRecord(providers[exportProviderID])
  if (!provider) return unavailable("unavailable", `quota provider ${exportProviderID} is absent`)
  const status = provider.status
  if (status === "unavailable") return unavailable("unavailable", `quota provider ${exportProviderID} is unavailable`)
  if (status !== "ok" && status !== "partial" && status !== "error") {
    return unavailable("unavailable", `quota provider ${exportProviderID} has an invalid status`)
  }
  const fetchedAtSeconds = finite(provider.fetchedAt)
  const fetchedAt = fetchedAtSeconds === undefined ? null : fetchedAtSeconds * 1000
  if (status === "error") return unavailable("unknown", `quota provider ${exportProviderID} returned an error`, fetchedAt)
  if (fetchedAt === null) return unavailable("unavailable", `quota provider ${exportProviderID} has no fetch timestamp`)
  // Use this provider's fetchedAt, not cacheAgeSeconds (which is the age of
  // the oldest row across every provider in the export).
  const ageSeconds = Math.max(0, (now - fetchedAt) / 1000)
  if (ageSeconds > options.maxAgeSeconds) return unavailable("stale", `quota snapshot is ${Math.floor(ageSeconds)}s old`, fetchedAt)

  const rawEntries = provider.entries
  if (!Array.isArray(rawEntries)) return unavailable("unknown", `quota provider ${exportProviderID} has no entries`, fetchedAt)
  const allQuotaEntries = rawEntries.map(asRecord).filter((entry): entry is Obj =>
    entry !== undefined && entry.resultType === "quota",
  )
  if (allQuotaEntries.length === 0) return unavailable("unknown", `quota provider ${exportProviderID} reports no quota rows`, fetchedAt)

  const matchingEntries = allQuotaEntries.filter((entry) => modelFamilyMatches(exportProviderID, entry, model.id))
  if (matchingEntries.length === 0) return unavailable("unknown", `no ${exportProviderID} quota window matches ${model.id}`, fetchedAt)
  const windows = matchingEntries.map(toWindow)
  const inferenceWindows = windows.filter((window) => !isNonInferenceWindow(window.label, window.id))
  if (inferenceWindows.length === 0) return unavailable("unknown", `quota provider ${exportProviderID} reports no inference windows`, fetchedAt)
  if (inferenceWindows.some((window) => window.resetsAt !== null && Date.parse(window.resetsAt) <= now)) {
    return { ...unavailable("stale", "one or more quota windows have passed their reported reset", fetchedAt), windows: inferenceWindows }
  }

  // A partial provider result may have omitted a tighter window. Known
  // exhausted quota still blocks; otherwise an incomplete set fails closed.
  const remaining = inferenceWindows
    .map((window) => window.remainingPercent)
    .filter((value): value is number => value !== null)
  const hasUnrestricted = inferenceWindows.some((window) => window.unrestricted)
  const hasUnknown = inferenceWindows.some((window) => window.remainingPercent === null && !window.unrestricted)
  if (remaining.some((value) => value <= 0)) {
    return { ...unavailable("exhausted", "at least one applicable quota window is exhausted", fetchedAt), windows: inferenceWindows }
  }
  if (status === "partial" || hasUnknown) {
    return { ...unavailable("unknown", status === "partial" ? "quota provider result is partial" : "one or more applicable quota windows have no percentage", fetchedAt), windows: inferenceWindows }
  }
  if (hasUnrestricted && remaining.length === 0) {
    return { ...unavailable("unrestricted", "provider reports an explicitly unlimited quota", fetchedAt), windows: inferenceWindows }
  }
  if (remaining.length === 0) return { ...unavailable("unknown", "no comparable quota percentage", fetchedAt), windows: inferenceWindows }

  const worstRemaining = Math.min(...remaining)
  if (worstRemaining <= reservePercent) {
    return {
      ...unavailable("reserved", `remaining quota ${worstRemaining}% is at or below the ${reservePercent}% reserve`, fetchedAt),
      remainingPercent: worstRemaining,
      windows: inferenceWindows,
    }
  }
  return {
    providerID: model.providerID,
    exportProviderID,
    status: "available",
    reason: `all ${remaining.length} applicable quota window(s) exceed the ${reservePercent}% reserve`,
    remainingPercent: worstRemaining,
    reservePercent,
    windows: inferenceWindows,
    fetchedAt,
  }
}

function exportProviderFor(providerID: string, options: QuotaExportOptions): string {
  const mapped = options.providers[providerID] ?? options.providers[providerID.toLowerCase()]
  if (mapped?.trim()) return mapped.trim().toLowerCase()
  const alias = options.aliases[providerID] ?? options.aliases[providerID.toLowerCase()]
  if (alias) {
    const aliased = options.providers[alias] ?? options.providers[alias.toLowerCase()] ?? DEFAULT_EXPORT_IDS[alias.toLowerCase()]
    if (aliased) return aliased
  }
  return DEFAULT_EXPORT_IDS[providerID.toLowerCase()] ?? providerID.toLowerCase()
}

function reserveFor(providerID: string, exportProviderID: string, options: QuotaExportOptions): number {
  const value = options.reserves[providerID] ?? options.reserves[exportProviderID]
  if (typeof value === "number" && Number.isFinite(value)) return clamp(value, 0, 0.9)
  // Codex-reported quota is only a conservative proxy for OpenCode's
  // ChatGPT entitlement; retain an extra 25% by default.
  return exportProviderID === "openai" ? Math.max(options.safetyMargin, 0.25) : options.safetyMargin
}

function modelFamilyMatches(providerID: string, entry: Obj, modelID: string): boolean {
  if (providerID !== "google-agy") return true
  const id = typeof entry.id === "string" ? entry.id.toLowerCase() : ""
  const name = typeof entry.name === "string" ? entry.name.toLowerCase() : ""
  const family = id.split(".")[1] ?? ""
  const model = modelID.toLowerCase()
  if (family === "gemini") return model.includes("gemini")
  if (family === "claude_gpt") return /claude|\bgpt\b/.test(model)
  if (family) return model.includes(family.replaceAll("_", "-")) || name.includes(model)
  return false
}

function toWindow(entry: Obj): ExportWindow {
  const name = typeof entry.name === "string" ? entry.name : "quota"
  const label = typeof entry.window === "string" && entry.window.trim() ? entry.window.trim() : name
  const windowID = typeof entry.id === "string" ? entry.id : name
  const percent = entry.renderType === "percent" && finite(entry.percentRemaining) !== undefined
    ? Math.min(100, finite(entry.percentRemaining)!)
    : null
  const value = entry.renderType === "value" && typeof entry.value === "string" ? entry.value.trim() : ""
  return {
    id: windowID,
    label,
    remainingPercent: percent,
    resetsAt: validEpochSeconds(entry.resetAt)
      ? new Date(entry.resetAt * 1000).toISOString()
      : null,
    durationSeconds: durationSeconds(entry.windowDurationMinutes, label),
    ...(windowID.toLowerCase().startsWith("google-agy.gemini.") ? { family: "gemini" } : {}),
    unrestricted: entry.resultType === "quota" && entry.renderType === "value" && /^unlimited(?:\b|\s)/i.test(value),
  }
}

function durationSeconds(duration: unknown, label: string): number | null {
  if (typeof duration === "number" && Number.isSafeInteger(duration) && duration > 0) return duration * 60
  const normalized = label.toLowerCase().trim()
  const known = WINDOW_SECONDS[normalized]
  if (known) return known
  const match = /^(\d+)\s*(s|m|h|d|w)$/i.exec(normalized)
  if (!match) return null
  const amount = Number(match[1])
  const multiplier: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 }
  return amount * multiplier[match[2]!.toLowerCase()]!
}

function isNonInferenceWindow(label: string, id: string): boolean {
  return /\bmcp\b/i.test(label) || /\.mcp(?:\.|$)/i.test(id) || /code review/i.test(label)
}

function expandExportPath(path: string): string {
  if (path === "~") return homedir()
  if (path.startsWith("~/") || path.startsWith("~\\")) {
    return join(homedir(), ...path.slice(2).split(/[\\/]+/u))
  }
  return path
}

function asRecord(value: unknown): Obj | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Obj : undefined
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function validEpochSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 8_640_000_000
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}
