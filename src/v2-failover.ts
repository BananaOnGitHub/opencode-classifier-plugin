import { classifyProviderError, type ProviderErrorInput, type ProviderHealth } from "./routing/health.ts"
import type { Trace } from "./trace.ts"
import type { ModelRef } from "./types.ts"
import { containsRouterReport, ROUTER_REPORT_METADATA_KEY } from "./v2-diagnostics.ts"
import type { RouteOutcome } from "./v2-route.ts"

/** The parts of the host's `session.hook("retry")` event the failover uses. */
export interface RetryEvent {
  readonly sessionID: string
  readonly model: { readonly providerID: string; readonly id: string }
  readonly error: ProviderErrorInput
  readonly attempt: number
  decision: { retry: false } | { retry: true; delay: number }
}

/** What the failover needs from the adapter. */
export interface FailoverDeps {
  readonly health: ProviderHealth
  /** True when the router chose the model that failed in this session. */
  readonly isRoutedModel: (sessionID: string, model: ModelRef) => boolean | Promise<boolean>
  /** Optional pool lookup so quota exhaustion cools down the shared pool. */
  readonly poolIDFor?: (model: ModelRef) => string | undefined
  /** Optional guard preventing blind replay if the turn already had side effects. */
  readonly canReplayTurn?: (sessionID: string) => Promise<{ readonly safe: boolean; readonly reason?: string }>
  /** Maximum failover retries per turn (defaults to unbounded for unit mocks). */
  readonly maxRetries?: number
  /** Track and bound failover attempts/visited models for the current turn. */
  readonly beginFailoverAttempt?: (sessionID: string, failed: ModelRef) => { readonly allowed: boolean; readonly attempt: number; readonly reason?: string }
  /** Route the session's last task again; cooling/visited candidates are excluded. */
  readonly reroute: (sessionID: string) => Promise<RouteOutcome | undefined>
  /** Switch the session to the new target; resolves false when the switch failed. */
  readonly switchTo: (sessionID: string, outcome: Extract<RouteOutcome, { kind: "routed" }>, note: string) => Promise<boolean>
  readonly trace: Trace
}

/**
 * Build the `retry` hook. When a model the router chose fails:
 * - User aborts and non-retryable invalid requests leave the host decision untouched.
 * - Otherwise, the failing model/provider/pool cools down based on error category
 *   and any provider-supplied retry/reset timestamp.
 * - If the current turn has not already executed tool side effects and the retry
 *   budget has not been exhausted, Auto reroutes to a healthy unvisited alternative
 *   and tells the host to retry at once.
 */
export function createFailoverHook(deps: FailoverDeps): (event: RetryEvent) => Promise<void> {
  return async (event) => {
    const failed: ModelRef = { providerID: event.model.providerID, id: event.model.id }
    const classified = classifyProviderError(event.error)
    if (classified.category === "aborted") return
    if (!(await deps.isRoutedModel(event.sessionID, failed))) return

    const poolID = deps.poolIDFor?.(failed)
    deps.health.recordFailure({ providerID: failed.providerID, id: failed.id, ...(poolID ? { poolID } : {}) }, classified)

    const details = {
      sessionID: event.sessionID,
      failed: `${failed.providerID}/${failed.id}`,
      category: classified.category,
      scope: classified.scope,
      error: `${event.error.type}${event.error.status === undefined ? "" : ` ${event.error.status}`}: ${event.error.message}`,
      attempt: event.attempt,
    }

    if (!classified.retryable) {
      deps.trace("v2 failover skipped non-retryable error", details)
      return
    }

    if (deps.maxRetries !== undefined && event.attempt > deps.maxRetries) {
      deps.trace("v2 failover retry cap reached", { ...details, maxRetries: deps.maxRetries })
      return
    }

    if (deps.canReplayTurn) {
      const replayCheck = await deps.canReplayTurn(event.sessionID)
      if (!replayCheck.safe) {
        deps.trace("v2 failover refused blind replay after partial turn/tool execution", {
          ...details,
          reason: replayCheck.reason,
        })
        return
      }
    }

    if (deps.beginFailoverAttempt) {
      const attemptState = deps.beginFailoverAttempt(event.sessionID, failed)
      if (!attemptState.allowed) {
        deps.trace("v2 failover stopped by attempt/loop guard", { ...details, reason: attemptState.reason })
        return
      }
    }

    const outcome = await deps.reroute(event.sessionID)
    if (outcome === undefined || outcome.kind !== "routed") {
      deps.trace("v2 failover found no alternative", { ...details, ...(outcome?.details ?? {}) })
      return
    }
    if (outcome.target.providerID === failed.providerID && outcome.target.id === failed.id) {
      deps.trace("v2 failover refused same-model loop", details)
      return
    }

    const note = `${details.failed} failed (${details.error}); retrying on ${outcome.target.providerID}/${outcome.target.id}.`
    if (!(await deps.switchTo(event.sessionID, outcome, note))) return
    event.decision = { retry: true, delay: 0 }
    deps.trace("v2 failover switched model", {
      ...details,
      model: `${outcome.target.providerID}/${outcome.target.id}`,
      coolingDown: deps.health.coolingDown(),
    })
  }
}

/**
 * Inspect recent session messages to detect whether the current turn already
 * executed tool calls or emitted substantial partial output that should not be
 * blindly replayed onto another model.
 */
export function hasCurrentTurnSideEffects(messages: readonly unknown[]): { readonly safe: boolean; readonly reason?: string } {
  if (!Array.isArray(messages) || messages.length === 0) return { safe: true }

  // Find the latest non-diagnostic user/synthetic prompt boundary; only assistant messages after it belong to the current turn.
  let startIndex = 0
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i] as { type?: unknown; text?: unknown; metadata?: Record<string, unknown> } | undefined
    if (msg?.type === "user" && (msg.metadata?.[ROUTER_REPORT_METADATA_KEY] !== undefined || (typeof msg.text === "string" && containsRouterReport(msg.text)))) {
      continue
    }
    if (msg?.type === "user" || msg?.type === "synthetic") {
      startIndex = i + 1
      break
    }
  }

  for (let i = startIndex; i < messages.length; i += 1) {
    const msg = messages[i] as { type?: unknown; content?: unknown } | undefined
    if (msg?.type !== "assistant" || !Array.isArray(msg.content)) continue
    let textChars = 0
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue
      const p = part as { type?: unknown; executed?: unknown; state?: { status?: unknown }; text?: unknown; name?: unknown }
      if (p.type === "tool") {
        const status = p.state?.status
        if (p.executed === true || status === "completed" || status === "running") {
          return {
            safe: false,
            reason: `tool "${typeof p.name === "string" ? p.name : "unknown"}" already ${p.executed ? "executed" : String(status)} in current turn`,
          }
        }
      }
      if (p.type === "text" && typeof p.text === "string") {
        textChars += p.text.trim().length
      }
    }
    if (textChars >= 200) {
      return { safe: false, reason: `assistant already emitted ${textChars} chars of partial output in current turn` }
    }
  }

  return { safe: true }
}
