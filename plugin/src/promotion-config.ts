// Promotion policy: the thresholds openclaw's dreaming sweep forwards into the
// short-term promotion round.
//
// WHY THIS IS A READER AND NOT A CONSTANT
//   Upstream's call site (`extensions/memory-core/src/dreaming.ts`) passes
//   `params.config.minScore`, `.limit`, `.minRecallCount`, `.minUniqueQueries`,
//   `.maxAgeDays` and `.recencyHalfLifeDays` -- config, not literals. Omitting them
//   would produce the same *numbers* (both ranking functions fall back to
//   `DEFAULT_PROMOTION_MIN_*`) while deleting the knobs, and 0.75 is unreachable for a
//   small corpus.
//
// WHY IT IS A TOP-LEVEL SECTION
//   `mergeOptions` in `config-file.ts` merges exactly one level deep inside nested
//   objects, so a nested `dreaming.promotion` block would be replaced wholesale by a
//   partial one -- the silent field-dropping that merge depth exists to prevent. A
//   top-level `promotion` object gets per-leaf merging, like `model` and `web`.
//
// WHERE THE DEFAULTS COME FROM
//   The recall/unique-query thresholds are imported from openclaw's own module rather
//   than restated, so there is one definition of each. `minScore` is mem-plus's own --
//   see MEM_PLUS_PROMOTION_MIN_SCORE below for why it no longer matches openclaw.
import {
  DEFAULT_MEMORY_DEEP_DREAMING_MIN_RECALL_COUNT,
  DEFAULT_MEMORY_DEEP_DREAMING_MIN_UNIQUE_QUERIES,
} from "openclaw/plugin-sdk/memory-core-host-status";

// DIVERGENCE from docs/memory-chain.md §3: that section records openclaw's gate
// `score >= 0.75`; mem-plus's own default is 0.5. Measured on the live store (82 entries,
// probe driving the real rankShortTermPromotionCandidates): 82/82 fail `score >= 0.75`
// alone -- the count gates are not what blocks them -- and `promotion: applied` has never
// run in the log, so the curated tier stays empty. At 0.5 seven candidates pass: two
// genuine outcomes (0.724, 0.597) plus session headers and one dreaming-staged residue,
// which the semantic-reward veto and apply-side eligibility still filter. Upstream keeps
// 0.75 and fixed the same symptom by raising phase caps (openclaw#64068, already vendored
// here); that fix assumes entries recur often enough for recency to stay high, which a
// 14-day half-life denies entries this corpus only touches occasionally.
//
// The industry shape backs a lower absolute lock: RecMem gates consolidation on recurrence
// count (that part stays -- minRecallCount/minUniqueQueries are both still 3), while
// Generative Agents and mem0 have no absolute promotion score at all. The knob remains
// open: config `promotion.minScore` overrides this.
const MEM_PLUS_PROMOTION_MIN_SCORE = 0.5;

/** What `rankShortTermPromotionCandidates` uses when `limit` is not finite: every candidate. */
const UNLIMITED = Number.POSITIVE_INFINITY;
/** `-1` is upstream's "no age limit" sentinel (`toFiniteNonNegativeInt(options.maxAgeDays, -1)`). */
const NO_AGE_LIMIT = -1;

/**
 * Which recalled episodic entries may enter `MEMORY.md`, and how many. These are the knobs
 * upstream forwards to `rankShortTermPromotionCandidates` and `applyShortTermPromotions`.
 */
export type PromotionConfig = {
  readonly enabled: boolean;
  /** Composite score a candidate must reach. mem-plus's default is 0.5; openclaw's is 0.75. */
  readonly minScore: number;
  /** How many times an entry must have been recalled. openclaw's default is 3. */
  readonly minRecallCount: number;
  /** How many distinct queries must have surfaced it. */
  readonly minUniqueQueries: number;
  /** Most promotions per round. Upstream's own default is "no limit". */
  readonly limit: number;
  /** Ignore entries older than this many days. Upstream's own default is unbounded. */
  readonly maxAgeDays: number;
};

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Permissive read: `ctx.options` is untyped JSON, exactly as for every other section. */
export function readPromotionConfig(options: unknown): PromotionConfig {
  const root =
    typeof options === "object" && options !== null ? (options as Record<string, unknown>) : {};
  const section =
    typeof root["promotion"] === "object" && root["promotion"] !== null
      ? (root["promotion"] as Record<string, unknown>)
      : {};

  return {
    enabled: section["enabled"] !== false,
    minScore: num(section["minScore"], MEM_PLUS_PROMOTION_MIN_SCORE),
    minRecallCount: num(section["minRecallCount"], DEFAULT_MEMORY_DEEP_DREAMING_MIN_RECALL_COUNT),
    minUniqueQueries: num(
      section["minUniqueQueries"],
      DEFAULT_MEMORY_DEEP_DREAMING_MIN_UNIQUE_QUERIES,
    ),
    limit: num(section["limit"], UNLIMITED),
    maxAgeDays: num(section["maxAgeDays"], NO_AGE_LIMIT),
  };
}