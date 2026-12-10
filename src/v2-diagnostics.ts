import type { Plugin } from "@opencode/plugin"
import { VIRTUAL_MODEL_ID, VIRTUAL_PROVIDER_ID, formatModelRef, sameModelRef } from "./config.ts"
import type { ModelQuotaSnapshot } from "./quota/opencode-export.ts"
import type { ProviderHealth } from "./routing/health.ts"
import type { RoutingExplanation } from "./routing/select.ts"
import type { SpendingController } from "./routing/spending.ts"
import type { Trace } from "./trace.ts"
import type { ModelRef, ResolvedOptions } from "./types.ts"

const AUTO_MODEL: ModelRef = { providerID: VIRTUAL_PROVIDER_ID, id: VIRTUAL_MODEL_ID }

export interface AutoStatusSnapshot {
  readonly sessionID: string
  readonly mode: "auto" | "armed" | "manual" | "child" | "unset"
  readonly currentModel: ModelRef | null
  readonly autoOwnedModel: ModelRef | null
  readonly discover: boolean
  readonly classifier: "local" | "external"
  readonly quota: {
    readonly enabled: boolean
    readonly exportAvailable: boolean
    readonly exportError?: string
    readonly maxAgeSeconds: number
  }
  readonly candidates: readonly {
    readonly ref: string
    readonly inCatalog: boolean
    readonly quotaStatus: string
    readonly remainingPercent: number | null
    readonly reservePercent: number
    readonly coolingDown: boolean
    readonly cooldownReason?: string
  }[]
  readonly cooldowns: ReturnType<ProviderHealth["snapshot"]>
  readonly fallback: {
    readonly freeEnabled: boolean
    readonly openrouterEnabled: boolean
    readonly allowAutoRouter: boolean
    readonly meteredRequiresConfirmation: true
  }
  readonly spending: {
    readonly enabled: boolean
    readonly maxSpendUsd: number
    readonly localSpentUsd: number
    readonly activeReservedUsd: number
    readonly requireExportAllowance: boolean
  }
  readonly lastDecision: RoutingExplanation | null
}

export interface DryRunResult {
  readonly target: ModelRef | null
  readonly tier: "subscription" | "free" | "openrouter" | "none"
  readonly requiresMeteredAuthorization: boolean
  readonly explanation: RoutingExplanation | null
  readonly error?: string
}

export function formatAutoStatusReport(status: AutoStatusSnapshot): string {
  const lines: string[] = []
  lines.push(`## Model Router — Auto Status`)
  lines.push(`- **Session**: \`${status.sessionID}\``)
  lines.push(`- **Auto Mode**: ${status.mode}`)
  lines.push(`- **Current Model**: ${status.currentModel ? `\`${formatModelRef(status.currentModel)}\`` : "none"}`)
  if (status.autoOwnedModel) {
    lines.push(`- **Persisted Auto Target**: \`${formatModelRef(status.autoOwnedModel)}\``)
  }
  lines.push(`- **Discovery**: ${status.discover ? "live catalog discovery enabled" : "explicit candidates"} | **Classifier**: ${status.classifier}`)
  lines.push(
    `- **Quota Export**: ${status.quota.enabled ? (status.quota.exportAvailable ? "readable" : `unavailable (${status.quota.exportError ?? "missing"})`) : "disabled (fail-closed)"} (maxAge ${status.quota.maxAgeSeconds}s)`,
  )
  lines.push(
    `- **Fallback**: free=${status.fallback.freeEnabled ? "on" : "off"}, openrouter=${status.fallback.openrouterEnabled ? "on" : "off"} (autoRouter=${status.fallback.allowAutoRouter ? "on" : "off"}), metered confirmation=required`,
  )
  lines.push(
    `- **Spending**: ${status.spending.enabled ? `enabled ($${status.spending.localSpentUsd.toFixed(4)} spent, $${status.spending.activeReservedUsd.toFixed(4)} reserved / $${status.spending.maxSpendUsd.toFixed(2)} cap)` : "disabled"}`,
  )

  if (status.candidates.length > 0) {
    lines.push("")
    lines.push("### Candidates & Quota")
    for (const c of status.candidates) {
      const pct = c.remainingPercent === null ? "n/a" : `${Math.round(c.remainingPercent)}%`
      const cool = c.coolingDown ? ` [COOLDOWN: ${c.cooldownReason ?? "active"}]` : ""
      const cat = c.inCatalog ? "catalog:ok" : "catalog:missing"
      lines.push(`- \`${c.ref}\`: ${cat}, quota=${c.quotaStatus} (${pct}, reserve ${c.reservePercent}%)${cool}`)
    }
  }

  const coolEntries = [
    ...Object.entries(status.cooldowns.pools).map(([id, info]) => `pool ${id}: ${info.reason}`),
    ...Object.entries(status.cooldowns.providers).map(([id, info]) => `provider ${id}: ${info.reason}`),
    ...Object.entries(status.cooldowns.models).map(([id, info]) => `model ${id}: ${info.reason}`),
  ]
  if (coolEntries.length > 0) {
    lines.push("")
    lines.push("### Active Cooldowns")
    for (const item of coolEntries) lines.push(`- ${item}`)
  }

  if (status.lastDecision) {
    lines.push("")
    lines.push(`### Last Routing Decision`)
    lines.push(`- ${status.lastDecision.summary}`)
  }

  return lines.join("\n")
}

export function formatRouterExplainReport(explanation: RoutingExplanation | null): string {
  if (!explanation) {
    return "No routing decision has been recorded for this session yet. Select **Model Router → Auto** and send a prompt (or run `/router-dry-run <prompt>`) to inspect routing."
  }

  const lines: string[] = []
  lines.push(`## Model Router — Decision Explanation`)
  lines.push(`- **Summary**: ${explanation.summary}`)
  if (explanation.selected) {
    const variant = explanation.selected.variant ? `#${explanation.selected.variant}` : ""
    lines.push(
      `- **Selected**: \`${explanation.selected.ref}${variant}\` (tier=${explanation.selected.tier}, effort=${explanation.selected.effort ?? "default"}, pool=${explanation.selected.poolID}, score=${explanation.selected.score.toFixed(3)})`,
    )
    if (explanation.selected.scoreBreakdown) {
      const b = explanation.selected.scoreBreakdown
      lines.push(
        `- **Score Breakdown**: quality=+${b.qualitySurplus.toFixed(3)}, capability=+${b.capabilityFit.toFixed(3)}, quotaPressure=-${b.quotaPressure.toFixed(3)}, expiring=+${b.expiringBonus.toFixed(3)}, burn=-${b.burnCost.toFixed(3)}, speed=+${b.speedFit.toFixed(3)}, switchPenalty=-${b.switchPenalty.toFixed(3)}`,
      )
    }
  } else {
    lines.push(`- **Selected**: none (${explanation.reason})`)
  }
  if (explanation.incumbent) {
    lines.push(`- **Incumbent**: \`${formatModelRef(explanation.incumbent)}\``)
  }
  if (explanation.relaxedFrom) {
    lines.push(`- **Quality Floor Relaxed**: from \`${explanation.relaxedFrom}\` to meet available candidates`)
  }

  const c = explanation.classification
  lines.push(
    `- **Classification (${c.source})**: complexity=${c.complexity}, requiredTier=${c.tier}, maxEffort=${c.maxEffort}, vision=${c.needsVision}, tools=${c.needsTools}, estInputTokens=${c.estimatedInputTokens}`,
  )
  if (c.signals.length > 0) {
    lines.push(`- **Signals**: ${c.signals.join(", ")}`)
  }

  const eligible = explanation.candidates.filter((item) => item.eligible)
  if (eligible.length > 0) {
    lines.push("")
    lines.push("### Eligible Candidates")
    for (const item of eligible.slice().sort((a, b) => b.score - a.score)) {
      const variant = item.variant ? `#${item.variant}` : ""
      const sticky = item.sticky ? " [sticky]" : ""
      const penalty = item.scoreBreakdown && item.scoreBreakdown.switchPenalty > 0
        ? `, switchPenalty=-${item.scoreBreakdown.switchPenalty.toFixed(3)}`
        : ""
      lines.push(
        `- \`${item.ref}${variant}\`: score=${item.score.toFixed(3)}, quota=${item.quotaStatus}${sticky}${penalty} — ${item.reason}`,
      )
    }
  }

  if (explanation.exclusions.length > 0) {
    lines.push("")
    lines.push("### Exclusions")
    for (const excl of explanation.exclusions) {
      lines.push(`- \`${excl.ref}\` (${excl.quotaStatus}): ${excl.reason}`)
    }
  }

  return lines.join("\n")
}

export function formatDryRunReport(promptText: string, result: DryRunResult): string {
  const lines: string[] = []
  lines.push(`## Model Router — Dry Run (No Inference, No Model Switch)`)
  lines.push(`- **Sample Length**: ${promptText.length} chars`)
  if (result.target) {
    lines.push(
      `- **Proposed Target**: \`${formatModelRef(result.target)}\` (tier=${result.tier}, requiresUserAuthorization=${result.requiresMeteredAuthorization})`,
    )
  } else {
    lines.push(`- **Proposed Target**: none (${result.error ?? "no eligible candidate"})`)
  }
  if (result.explanation) {
    lines.push("")
    lines.push(formatRouterExplainReport(result.explanation))
  }
  return lines.join("\n")
}

export const ROUTER_REPORT_METADATA_KEY = "modelRouterDiagnostic"
const QUOTA_REPORT_METADATA_KEY = "opencodeQuota"

export type RouterReportMetadata = {
  readonly command: string
  readonly title: string
  readonly at: number
}

const ROUTER_REPORT_START = "[Model Router report]"
const ROUTER_REPORT_END = "[End of Model Router report]"
const ROUTER_REPORT_BLOCKS = /\[Model Router report\][\s\S]*?\[End of Model Router report\]/g

export function formatRouterReportMessage(report: string): string {
  return `${ROUTER_REPORT_START}\n${report.trimEnd()}\n${ROUTER_REPORT_END}`
}

export function containsRouterReport(text: string): boolean {
  return text.includes(ROUTER_REPORT_START)
}

export function removeRouterReports(text: string): string {
  return text.replace(ROUTER_REPORT_BLOCKS, "")
}

export function isDiagnosticReportPrompt(event: {
  readonly prompt?: { readonly text?: string }
  readonly metadata?: Record<string, unknown>
}): boolean {
  if (event.metadata?.[ROUTER_REPORT_METADATA_KEY] !== undefined) return true
  if (event.metadata?.[QUOTA_REPORT_METADATA_KEY] !== undefined) return true
  return typeof event.prompt?.text === "string" && containsRouterReport(event.prompt.text)
}

export interface DiagnosticHookMessagePart {
  readonly type: string
  readonly text?: string | null
}

export interface DiagnosticHookMessage {
  readonly role: string
  readonly metadata?: Record<string, unknown>
  readonly content: ReadonlyArray<DiagnosticHookMessagePart>
}

export function hasRouterReportText(part: DiagnosticHookMessagePart): boolean {
  return part.type === "text" && typeof part.text === "string" && containsRouterReport(part.text)
}

/**
 * Drops tagged diagnostic report messages and strips report blocks out of copied
 * user text (such as compaction checkpoints and title prompts) so diagnostic
 * reports never reach model requests.
 */
export function withoutRouterReports<M extends DiagnosticHookMessage>(messages: readonly M[]): M[] {
  return messages.flatMap((message): M[] => {
    if (message.role !== "user") return [message]
    if (message.metadata?.[ROUTER_REPORT_METADATA_KEY] !== undefined) return []
    if (!message.content.some(hasRouterReportText)) return [message]
    const content = message.content.map((part) =>
      hasRouterReportText(part) ? { ...part, text: removeRouterReports(part.text as string) } : part,
    )
    return [{ ...message, content }]
  })
}

export async function emitDiagnosticNotice(
  ctx: Plugin.Context,
  sessionID: string,
  command: string,
  title: string,
  text: string,
  trace: Trace,
): Promise<void> {
  trace("v2 Auto diagnostic", { sessionID, command, title, text })
  const session = ctx.session as {
    wait?: Plugin.Context["session"]["wait"]
    prompt?: Plugin.Context["session"]["prompt"]
    synthetic?: Plugin.Context["session"]["synthetic"]
  } | undefined
  if (typeof session?.prompt === "function") {
    // Wait for any active turn to finish so `delivery: "steer"` does not inject mid-turn.
    if (typeof session.wait === "function") {
      await session.wait({ sessionID }).catch(() => undefined)
    }
    const metadata: RouterReportMetadata = { command, title, at: Date.now() }
    // OpenCode Desktop 2.5.1 displays `synthetic` only as a collapsed/truncated single line
    // under Updates; posting via `session.prompt` with `delivery: "steer", resume: false`
    // renders the full Markdown report without triggering inference, and hooks strip it
    // from model context/compaction/generate/title requests.
    await session.prompt({
      sessionID,
      text: formatRouterReportMessage(text),
      metadata: { [ROUTER_REPORT_METADATA_KEY]: metadata },
      delivery: "steer",
      resume: false,
    }).catch(() => undefined)
    return
  }
  if (typeof session?.synthetic === "function") {
    await session.synthetic({
      sessionID,
      text,
      description: title,
      delivery: "queue",
      resume: false,
    }).catch(() => undefined)
  }
}

export function determineAutoMode(input: {
  readonly session: { readonly parentID?: string | undefined; readonly model?: ModelRef | undefined }
  readonly persistedModel?: ModelRef | undefined
}): AutoStatusSnapshot["mode"] {
  if (input.session.parentID) return "child"
  if (!input.session.model) return "unset"
  if (sameModelRef(input.session.model, AUTO_MODEL)) return "armed"
  if (input.persistedModel && sameModelRef(input.session.model, input.persistedModel)) return "auto"
  return "manual"
}

export async function readSpendingSummary(
  spending: SpendingController,
  options: ResolvedOptions["routing"]["models"]["spending"],
): Promise<AutoStatusSnapshot["spending"]> {
  const state = await spending.inspect()
  return {
    enabled: options.enabled,
    maxSpendUsd: options.maxSpendUsd,
    localSpentUsd: state.localSpentUsd,
    activeReservedUsd: state.reservations.reduce((sum, item) => sum + item.amountUsd, 0),
    requireExportAllowance: options.requireExportAllowance,
  }
}

export function summarizeQuotaSnapshot(
  ref: string,
  inCatalog: boolean,
  snapshot: ModelQuotaSnapshot | undefined,
  cooldown: ReturnType<ProviderHealth["isTargetCoolingDown"]>,
): AutoStatusSnapshot["candidates"][number] {
  return {
    ref,
    inCatalog,
    quotaStatus: snapshot?.status ?? "unknown",
    remainingPercent: snapshot?.remainingPercent ?? null,
    reservePercent: snapshot?.reservePercent ?? 0,
    coolingDown: cooldown.coolingDown,
    ...(cooldown.reason ? { cooldownReason: cooldown.reason } : {}),
  }
}
