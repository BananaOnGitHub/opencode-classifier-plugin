/**
 * Profile resolution: curated rows win, every other model gets a derived
 * profile, and measured speed replaces the static speed estimate of both.
 * Curation is keyed by model alone, so every provider serving a model gets the
 * same row; measured speed stays keyed by the real provider.
 */

import type { ModelProfileOverride } from "../types.ts"
import type { CatalogModel, ModelProfile } from "./contracts.ts"
import { deriveProfile } from "./derive.ts"
import { canonicalModelID } from "./model-id.ts"
import { profileFor, type PricedModelProfile } from "./profiles.ts"
import type { ReferenceIndex } from "./reference.ts"
import type { SpeedTracker } from "./speed.ts"

/** Everything a profile can be resolved from. */
export interface ProfileSources {
  readonly reference: ReferenceIndex
  readonly speed: SpeedTracker
  /** Clock source for the staleness rule of derived profiles. */
  readonly now: () => number
  /** User-configured capability profile overrides keyed by ref, model ID, or glob. */
  readonly overrides?: Readonly<Record<string, ModelProfileOverride>>
  /** Optional mapping from picker ID to wire/reference ID for profile fallback lookup. */
  readonly wireModelIDs?: Readonly<Record<string, string>>
}

/**
 * Build the resolver the catalog uses for each candidate.
 *
 * @param sources Reference index, speed tracker, clock, and optional overrides.
 * @returns A function from a catalog model to its profile.
 */
export function profileResolver(sources: ProfileSources): (model: CatalogModel) => ModelProfile {
  return (model) => {
    const ref = `${model.providerID}/${model.modelID}`
    const wireID = sources.wireModelIDs?.[ref]
    const base =
      profileFor(model.modelID) ??
      (wireID ? profileFor(wireID) : undefined) ??
      deriveProfile(model, sources.reference, sources.now())
    const override = findProfileOverride(sources.overrides, ref, model.modelID, wireID)
    const merged = override ? applyProfileOverride(base, override) : base
    const measuredSpeed = override?.speed !== undefined ? merged.speed : sources.speed.score(ref, merged.speed)
    return { ...merged, speed: measuredSpeed }
  }
}

function findProfileOverride(
  overrides: Readonly<Record<string, ModelProfileOverride>> | undefined,
  ref: string,
  modelID: string,
  wireID?: string,
): ModelProfileOverride | undefined {
  if (!overrides) return undefined
  const canonical = canonicalModelID(modelID)
  const wireCanonical = wireID ? canonicalModelID(wireID) : undefined
  const keys = [ref, modelID, canonical, ...(wireID ? [wireID, wireCanonical!] : [])]
  for (const key of keys) {
    if (overrides[key] !== undefined) return overrides[key]
  }
  const lowerKeys = keys.map((k) => k.toLowerCase())
  for (const [pattern, override] of Object.entries(overrides)) {
    const normalized = pattern.toLowerCase()
    if (!normalized.includes("*")) {
      if (lowerKeys.includes(normalized)) return override
      continue
    }
    const regex = globToRegex(normalized)
    if (lowerKeys.some((candidate) => regex.test(candidate))) return override
  }
  return undefined
}

function applyProfileOverride(base: ModelProfile, override: ModelProfileOverride): ModelProfile {
  const baseCost = (base as Partial<PricedModelProfile>).costPerMTok
  const cost = override.costPerMTok
    ? {
        input: override.costPerMTok.input ?? baseCost?.input ?? 0,
        output: override.costPerMTok.output ?? baseCost?.output ?? 0,
        cacheRead: override.costPerMTok.cacheRead ?? baseCost?.cacheRead ?? 0,
        cacheWrite: override.costPerMTok.cacheWrite ?? baseCost?.cacheWrite ?? 0,
      }
    : baseCost
  return {
    ...base,
    ...(override.tier !== undefined ? { tier: override.tier } : {}),
    ...(override.coding !== undefined ? { coding: override.coding } : {}),
    ...(override.reasoning !== undefined ? { reasoning: override.reasoning } : {}),
    ...(override.research !== undefined ? { research: override.research } : {}),
    ...(override.toolUse !== undefined ? { toolUse: override.toolUse } : {}),
    ...(override.speed !== undefined ? { speed: override.speed } : {}),
    ...(override.effortCost !== undefined ? { effortCost: { ...base.effortCost, ...override.effortCost } } : {}),
    ...(cost !== undefined ? { costPerMTok: cost } : {}),
    source: `Configured profile override (base: ${base.source})`,
    confidence: "high",
  }
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")
  return new RegExp(`^${escaped}$`)
}
