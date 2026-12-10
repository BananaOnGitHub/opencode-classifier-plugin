import type { Plugin } from "@opencode/plugin"
import { formatModelRef } from "../config.ts"
import type { ModelRef } from "../types.ts"
import type { SpendingCheckResult } from "./spending.ts"

const DEFAULT_AUTHORIZATION_TIMEOUT_MS = 60_000

export interface MeteredAuthorizationRequest {
  readonly sessionID: string
  readonly target: ModelRef
  readonly spending: SpendingCheckResult
  readonly fallbackReason: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface MeteredAuthorizationResult {
  readonly authorized: boolean
  readonly reason: string
}

/**
 * Determine whether a candidate is guaranteed non-billable (either a verified
 * subscription model with verified quota, or a verified genuinely free model).
 * Anything else is treated as potentially billable and requires explicit
 * single-request user authorization.
 */
export function isPotentiallyBillable(input: {
  readonly verifiedSubscription: boolean
  readonly verifiedFree: boolean
}): boolean {
  return !input.verifiedSubscription && !input.verifiedFree
}

/**
 * Require explicit, single-request user confirmation via OpenCode 2.5.1's
 * `ctx.session.form` before dispatching any potentially billable inference.
 *
 * Defaults to denying if the form API is unavailable, cancelled, timed out,
 * or answered with anything other than `approve === true`. Authorization is
 * never persisted across turns.
 */
export async function requestMeteredAuthorization(
  ctx: Plugin.Context,
  request: MeteredAuthorizationRequest,
): Promise<MeteredAuthorizationResult> {
  const formApi = (ctx.session as { form?: Plugin.Context["session"]["form"] } | undefined)?.form
  const eventApi = ctx.event
  if (typeof formApi?.create !== "function" || typeof eventApi?.subscribe !== "function") {
    return {
      authorized: false,
      reason: "pre-dispatch confirmation mechanism is unavailable; manual model selection required for potentially billable inference",
    }
  }

  const ref = formatModelRef(request.target)
  const costText = request.spending.pricingComplete
    ? `~$${request.spending.estimatedRequestUsd.toFixed(4)} USD`
    : `~$${request.spending.estimatedRequestUsd.toFixed(4)} USD (conservative estimate; pricing incomplete)`
  const remainingText =
    request.spending.effectiveRemainingUsd !== null
      ? `$${request.spending.effectiveRemainingUsd.toFixed(4)} USD`
      : "unknown"
  const budgetText = `$${request.spending.configuredBudgetUsd.toFixed(2)} USD`

  const description = [
    `Provider / Model: ${ref}`,
    `Estimated cost: ${costText}`,
    `Remaining budget: ${remainingText} (configured cap: ${budgetText})`,
    `Reason for fallback: ${request.fallbackReason}`,
    `Authorization applies to this single request only.`,
  ].join("\n")

  const controller = new AbortController()
  const onParentAbort = () => controller.abort()
  request.signal?.addEventListener("abort", onParentAbort, { once: true })

  let formID: string | undefined
  try {
    // Subscribe BEFORE creating the form so synchronous test hosts or fast replies are never missed.
    const events = eventApi.subscribe({
      types: ["form.replied", "form.cancelled"],
      signal: controller.signal,
    })

    const waiter = waitForFormDecision(events, () => formID, request.sessionID, request.timeoutMs ?? DEFAULT_AUTHORIZATION_TIMEOUT_MS, controller)
    const created = await formApi.create({
      sessionID: request.sessionID,
      title: "Confirm Metered Inference",
      fields: [
        {
          key: "approve",
          type: "boolean",
          required: true,
          default: false,
          title: `Allow single metered request on ${ref}?`,
          description,
        },
      ],
    })
    formID = created.id
    return await waiter
  } catch (error) {
    controller.abort()
    return {
      authorized: false,
      reason: `metered inference denied (${error instanceof Error ? error.message : String(error)})`,
    }
  } finally {
    controller.abort()
    request.signal?.removeEventListener("abort", onParentAbort)
  }
}

async function waitForFormDecision(
  events: AsyncIterable<{ type: string; data?: Record<string, unknown> }>,
  getFormID: () => string | undefined,
  sessionID: string,
  timeoutMs: number,
  controller: AbortController,
): Promise<MeteredAuthorizationResult> {
  const timer = setTimeout(() => controller.abort(), Math.max(50, timeoutMs))
  if (typeof (timer as { unref?: () => void }).unref === "function") (timer as { unref: () => void }).unref()
  try {
    for await (const event of events) {
      const formID = getFormID()
      const data = event.data
      if (!data || data.sessionID !== sessionID) continue
      if (formID !== undefined && data.id !== formID) continue
      if (event.type === "form.cancelled") {
        return { authorized: false, reason: "user cancelled metered inference confirmation" }
      }
      if (event.type === "form.replied") {
        const answer = data.answer as Record<string, unknown> | undefined
        if (answer?.approve === true) {
          return { authorized: true, reason: "approved by user for this single request" }
        }
        return { authorized: false, reason: "user declined metered inference confirmation" }
      }
    }
    return { authorized: false, reason: "metered inference confirmation timed out or was aborted" }
  } catch {
    return { authorized: false, reason: "metered inference confirmation did not complete" }
  } finally {
    clearTimeout(timer)
  }
}
