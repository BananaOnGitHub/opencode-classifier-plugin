import type { ResolvedOptions, RouteClassification } from "../types.ts"
import { requirementsFromRoute, type TaskRequirementsInput } from "../classifier.ts"
import type { TaskRequirements } from "./contracts.ts"

/** Attachment metadata observed on a V2 prompt. */
export interface LocalPromptAttachment {
  readonly uri?: string | undefined
  readonly name?: string | undefined
  readonly description?: string | undefined
  readonly mime?: string | undefined
}

/** Local, host-observable inputs used to classify a turn without any LLM call. */
export interface LocalTaskInput {
  readonly promptText: string
  readonly files?: readonly LocalPromptAttachment[] | undefined
  readonly skillsCount?: number | undefined
  /** Current session context window usage (tokens) before this prompt, if known. */
  readonly sessionContextTokens?: number | undefined
  readonly priorTurnCount?: number | undefined
  readonly agent?: string | undefined
}

/** Structured output of local task classification. */
export interface LocalTaskClassification {
  readonly route: RouteClassification
  readonly context: TaskRequirementsInput & {
    readonly coding: number
    readonly classificationSource: "local"
    readonly signals: readonly string[]
  }
}

const IMAGE_EXTENSION = /\.(png|jpe?g|webp|gif|bmp|tiff?)(?:$|[?#])/i
const VISUAL_INSPECT = /\b(?:this|the|attached|pasted|uploaded)\s+(?:screenshot|image|diagram|photo|picture)\b|\b(?:screenshot|diagram)\b.*\b(?:look|see|read|analy[sz]e|inspect|check|explain|fix)\b/i

const FAST_MECHANICAL = /\b(?:typo|typos|rename|format|reformat|whitespace|indent|comment|docstring|grammar|spelling|quick question|briefly|one-?liner|translate|define)\b/i
const PURE_QA = /^(?:what\s+is|what\s+does|how\s+do\s+i|why\s+does|explain|define|summarize|translate|convert|list)\b/i

const CODING_VERBS = /\b(?:implement|refactor|fix|debug|patch|test|tests|unit test|compile|build|lint|typecheck|write|add|update|modify|edit|create|wire|integrate|optimize)\b/i
const CODE_ARTIFACTS = /```|`[^`\n]+`|\b(?:function|class|interface|const|let|import|export|async|await|return|throw|error|exception|stack trace|stderr|stdout)\b|(?:[\w.-]+\/[\w./-]+|\b[\w.-]+\.(?:ts|tsx|js|jsx|py|rs|go|java|json|jsonc|md|sh|yaml|yml|sql|css|html)\b)/i

const RESEARCH_SIGNALS = /\b(?:investigate|explore|research|audit|analy[sz]e|compare|benchmark|trace|find\s+where|search\s+for|look\s+up|understand\s+how|how\s+does\b.*\bwork|across\s+the\s+(?:repo|codebase|project)|all\s+files|every\s+caller|architecture\s+overview|code\s+review|review\s+(?:this|the)\s+(?:pr|diff|changes|codebase))\b/i

const DEEP_ARCHITECTURE = /\b(?:architect|architecture|system\s+design|design\s+doc|trade-?offs?|rfc|multi-?file|multi-?module|across\s+modules|end-?to-?end|rewrite|overhaul|state\s+machine|distributed)\b/i
const DEEP_DEBUGGING = /\b(?:race\s+condition|deadlock|memory\s+leak|flaky|intermittent|root\s+cause|subtle\s+bug|concurrency|heisenbug|regression|corruption|infinite\s+loop|hangs?)\b/i
const DEEP_ALGO = /\b(?:algorithm|time\s+complexity|dynamic\s+programming|graph|parser|compiler|type\s+system|cryptograph|zero-?knowledge|consensus)\b/i

const HIGH_RISK_SECURITY = /\b(?:security|vulnerabilit(?:y|ies)|cve|auth(?:entication|orization)?|oauth|permission|privilege|credential|secret|api\s*key|encrypt|decrypt|xss|sqli|csrf|injection)\b/i
const HIGH_RISK_OPS = /\b(?:production|prod\b|deploy|release|rollback|migration|migrate|drop\s+table|truncate|rm\s+-rf|force\s+push|git\s+push|reset\s+--hard|billing|payment|invoice|charge|irreversible|delete\s+all)\b/i

/**
 * Deterministically classify a prompt and its local session context into
 * routing signals without performing any external inference request.
 */
export function classifyTaskLocally(input: LocalTaskInput): LocalTaskClassification {
  const text = input.promptText.trim()
  const files = input.files ?? []
  const skillsCount = input.skillsCount ?? 0
  const sessionContextTokens = nonNegative(input.sessionContextTokens)
  const signals: string[] = []

  const needsVision = hasVisionNeed(text, files)
  if (needsVision) signals.push("vision: image input")

  const hasCodeArtifact = CODE_ARTIFACTS.test(text)
  const hasCodingVerb = CODING_VERBS.test(text)
  const hasResearch = RESEARCH_SIGNALS.test(text)
  const hasDeepArch = DEEP_ARCHITECTURE.test(text)
  const hasDeepDebug = DEEP_DEBUGGING.test(text)
  const hasDeepAlgo = DEEP_ALGO.test(text)
  const hasRiskSecurity = HIGH_RISK_SECURITY.test(text)
  const hasRiskOps = HIGH_RISK_OPS.test(text)
  const hasFastHint = FAST_MECHANICAL.test(text)
  const isPureQa = PURE_QA.test(text) && !hasCodingVerb && !hasCodeArtifact && files.length === 0 && skillsCount === 0

  const needsTools = files.length > 0 || skillsCount > 0 || hasCodeArtifact || hasCodingVerb || hasResearch || hasDeepDebug || !isPureQa
  if (!needsTools) signals.push("qa: no workspace tools needed")

  // Coding intensity (0..1)
  let coding = 0.25
  if (hasCodingVerb) coding += 0.35
  if (hasCodeArtifact) coding += 0.25
  if (files.length > 0 || skillsCount > 0) coding += 0.1
  if (isPureQa) coding = 0.15
  coding = clamp01(coding)
  if (coding >= 0.7) signals.push("coding: implementation/edit")

  // Research intensity (0..1)
  let research = 0.1
  if (hasResearch) research += 0.55
  if (/\b(?:compare|trade-?offs?|audit|explore|investigate)\b/i.test(text)) research += 0.15
  if (input.agent?.toLowerCase() === "explore" || input.agent?.toLowerCase() === "plan") research += 0.25
  if (files.length >= 3) research += 0.1
  research = clamp01(research)
  if (research >= 0.58) signals.push("research: exploration/analysis")

  // Deep reasoning intensity (0..1)
  const listItems = (text.match(/^(?:\s*[-*]|\s*\d+\.)\s+/gm) ?? []).length
  let deepReasoning = 0.15
  if (hasDeepArch) deepReasoning += 0.45
  if (hasDeepDebug) deepReasoning += 0.5
  if (hasDeepAlgo) deepReasoning += 0.45
  if (text.length >= 1_200 || listItems >= 4) deepReasoning += 0.25
  if (input.agent?.toLowerCase() === "plan") deepReasoning += 0.3
  if (hasCodingVerb && hasResearch && text.length >= 240) deepReasoning += 0.2
  if (hasFastHint && !hasDeepArch && !hasDeepDebug && !hasDeepAlgo && text.length <= 280) {
    deepReasoning = Math.min(deepReasoning, 0.15)
  }
  deepReasoning = clamp01(deepReasoning)
  if (deepReasoning >= 0.72) signals.push("reasoning: deep multi-step")

  // Risk intensity (0..1)
  let highRisk = 0.05
  if (hasRiskSecurity) highRisk += 0.45
  if (hasRiskOps) highRisk += 0.45
  if (hasRiskSecurity && hasRiskOps) highRisk += 0.2
  highRisk = clamp01(highRisk)
  if (highRisk >= 0.72) signals.push("risk: security/production")

  // Complexity band
  let complexity: RouteClassification["complexity"] = "normal"
  let complexityProbability = 0.78

  const deepSignalCount = [hasDeepArch, hasDeepDebug, hasDeepAlgo, text.length >= 1_500, listItems >= 5].filter(Boolean).length
  if (deepReasoning >= 0.72 || highRisk >= 0.72 || deepSignalCount >= 2) {
    complexity = "deep"
    complexityProbability = clamp01(0.74 + deepSignalCount * 0.06 + (highRisk >= 0.72 ? 0.08 : 0))
    signals.push("complexity: deep")
  } else if (
    (hasFastHint || isPureQa || (text.length <= 140 && !hasCodingVerb)) &&
    text.length <= 320 &&
    deepReasoning < 0.35 &&
    highRisk < 0.35 &&
    research < 0.4 &&
    files.length <= 1 &&
    !hasDeepArch &&
    !hasDeepDebug
  ) {
    complexity = "fast"
    complexityProbability = hasFastHint || isPureQa ? 0.88 : 0.8
    signals.push("complexity: fast/mechanical")
  } else {
    signals.push("complexity: standard")
  }

  // Context & token forecast
  const promptTokens = text.length === 0 ? 0 : Math.max(32, Math.ceil(text.length / 4))
  const attachmentTokens = files.reduce((sum, file) => sum + estimateAttachmentTokens(file), 0)
  const estimatedInputTokens = Math.max(64, sessionContextTokens + promptTokens + attachmentTokens)
  const estimatedOutputTokens = complexity === "deep" ? 6_000 : complexity === "fast" ? 500 : 2_000
  const estimatedTurns = complexity === "deep" ? 6 : research >= 0.5 ? 4 : complexity === "fast" ? 1 : 3

  if (estimatedInputTokens >= 100_000) {
    signals.push(`context: large (~${Math.round(estimatedInputTokens / 1000)}k tok)`)
  }

  return {
    route: {
      complexity,
      complexityProbability,
      deepReasoning,
      highRisk,
      research,
    },
    context: {
      estimatedInputTokens,
      estimatedOutputTokens,
      estimatedTurns,
      needsTools,
      needsVision,
      coding,
      classificationSource: "local",
      signals,
    },
  }
}

/** Convenience helper turning a local prompt input straight into {@link TaskRequirements}. */
export function localRequirementsFor(
  input: LocalTaskInput,
  options: ResolvedOptions,
): TaskRequirements {
  const classified = classifyTaskLocally(input)
  return requirementsFromRoute(classified.route, options, classified.context)
}

function hasVisionNeed(text: string, files: readonly LocalPromptAttachment[]): boolean {
  for (const file of files) {
    const uri = file.uri ?? ""
    const name = file.name ?? ""
    const mime = file.mime ?? ""
    if (
      mime.toLowerCase().startsWith("image/") ||
      /^data:image\//i.test(uri) ||
      IMAGE_EXTENSION.test(uri) ||
      IMAGE_EXTENSION.test(name)
    ) {
      return true
    }
  }
  return VISUAL_INSPECT.test(text)
}

function estimateAttachmentTokens(file: LocalPromptAttachment): number {
  const uri = file.uri ?? ""
  const name = file.name ?? ""
  const mime = file.mime ?? ""
  if (
    mime.toLowerCase().startsWith("image/") ||
    /^data:image\//i.test(uri) ||
    IMAGE_EXTENSION.test(uri) ||
    IMAGE_EXTENSION.test(name)
  ) {
    return 1_500
  }
  const descLen = file.description?.length ?? 0
  return Math.max(800, Math.ceil(descLen / 4))
}

function nonNegative(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}
