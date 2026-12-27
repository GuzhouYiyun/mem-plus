import type { MemoryEntryProvenance } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { applyImportanceMultiplier } from "./importance.js";
import { applyMMRToHybridResults, type MMRConfig, DEFAULT_MMR_CONFIG } from "./mmr.js";
import {
  applyProjectRanking,
  hasValidProjectAnnotation,
  prepareActiveProjectKeys,
  projectScoreMultiplier,
} from "./project-ranking.js";
import {
  applyTemporalDecayToHybridResults,
  type TemporalDecayConfig,
  DEFAULT_TEMPORAL_DECAY_CONFIG,
} from "./temporal-decay.js";

type HybridSource = string;
type ExactPathSpecificity = 0 | 1 | 2 | 3;

export type HybridSearchResult<TSource extends HybridSource = HybridSource> = {
  /** Optional host identity for multiple fragments of the same source line. */
  chunkId?: string;
  path: string;
  startLine: number;
  endLine: number;
  score: number;
  vectorScore: number;
  textScore: number;
  snippet: string;
  source: TSource;
  importance?: number;
  triggers?: string;
  projectKey?: string;
  provenance?: MemoryEntryProvenance;
};

type RankedHybridResult<TSource extends HybridSource = HybridSource> =
  HybridSearchResult<TSource> & {
    eligibilityScore: number;
  };

type HybridCandidate<TSource extends HybridSource = HybridSource> = Omit<
  HybridSearchResult<TSource>,
  "score" | "vectorScore" | "textScore"
> & {
  id: string;
  exactPathSpecificity?: ExactPathSpecificity;
};

type HybridVectorResult<TSource extends HybridSource = HybridSource> = HybridCandidate<TSource> & {
  vectorScore: number;
};

type HybridKeywordResult<TSource extends HybridSource = HybridSource> = HybridCandidate<TSource> & {
  textScore: number;
  hasBodyMatch?: boolean;
  rankingScore?: number;
  pathScore?: number;
};

export { buildFtsQuery } from "./keyword-query.js";

export function scoreExactPathTieForTemporalDecay(contentScore: number): number {
  return (1 + Math.max(0, Math.min(1, contentScore))) / 2;
}

// OpenClaw #177450 calibrates saturated BM25 scores against the strongest vector
// candidate. Invalid project annotations must not set that query-wide scale.
function createKeywordScoreScale(keywordScores: number[], bestVectorScore: number) {
  if (bestVectorScore === 0) {
    return (score: number) => score;
  }
  const relevance = (score: number) => score / (1 - score);
  const strongest = Math.max(0, ...keywordScores.filter((score) => score < 1).map(relevance));
  return (score: number) => {
    if (score <= 0) {
      return score;
    }
    const share = score >= 1 ? 1 : relevance(score) / strongest;
    return Math.min(score, share * bestVectorScore);
  };
}

export async function mergeHybridResults<TSource extends HybridSource>(params: {
  preserveChunkId?: boolean;
  vector: HybridVectorResult<TSource>[];
  keyword: HybridKeywordResult<TSource>[];
  vectorWeight: number;
  textWeight: number;
  isNonTextMediaPath?: (path: string) => boolean;
  workspaceDir?: string;
  sessionSourceMtimes?: ReadonlyMap<string, number | undefined>;
  memorySourceMtimes?: ReadonlyMap<string, number | undefined>;
  /** MMR configuration for diversity-aware re-ranking */
  mmr?: Partial<MMRConfig>;
  /** Temporal decay configuration for recency-aware scoring */
  temporalDecay?: Partial<TemporalDecayConfig>;
  activeProjectKeys?: readonly string[];
  /** Test hook for deterministic time-dependent behavior */
  nowMs?: number;
}): Promise<RankedHybridResult<TSource>[]> {
  const byId = new Map<
    string,
    HybridCandidate<TSource> & {
      vectorScore: number;
      textScore: number;
      rankingScore: number;
      pathScore: number;
      exactPathSpecificity: ExactPathSpecificity;
      hasBodyMatch: boolean;
      hasVector: boolean;
      hasKeyword: boolean;
    }
  >();

  for (const r of params.vector) {
    byId.set(r.id, {
      id: r.id,
      path: r.path,
      startLine: r.startLine,
      endLine: r.endLine,
      source: r.source,
      snippet: r.snippet,
      vectorScore: r.vectorScore,
      textScore: 0,
      rankingScore: 0,
      pathScore: 0,
      exactPathSpecificity: r.exactPathSpecificity ?? 0,
      hasBodyMatch: false,
      hasVector: true,
      hasKeyword: false,
      importance: r.importance,
      triggers: r.triggers,
      projectKey: r.projectKey,
      ...(r.provenance ? { provenance: r.provenance } : {}),
    });
  }

  for (const r of params.keyword) {
    const exactPathSpecificity = r.exactPathSpecificity ?? 0;
    const existing = byId.get(r.id);
    if (existing) {
      existing.textScore = r.textScore;
      existing.hasBodyMatch = r.hasBodyMatch ?? r.textScore > 0;
      existing.rankingScore = r.rankingScore ?? r.textScore;
      existing.pathScore = r.pathScore ?? 0;
      existing.exactPathSpecificity = Math.max(
        existing.exactPathSpecificity,
        exactPathSpecificity,
      ) as ExactPathSpecificity;
      existing.hasKeyword = true;
      existing.importance ??= r.importance;
      existing.triggers ??= r.triggers;
      existing.projectKey ??= r.projectKey;
      if (!existing.provenance && r.provenance) {
        existing.provenance = r.provenance;
      }
      if (r.snippet && r.snippet.length > 0) {
        existing.snippet = r.snippet;
      }
    } else {
      byId.set(r.id, {
        id: r.id,
        path: r.path,
        startLine: r.startLine,
        endLine: r.endLine,
        source: r.source,
        snippet: r.snippet,
        vectorScore: 0,
        textScore: r.textScore,
        rankingScore: r.rankingScore ?? r.textScore,
        pathScore: r.pathScore ?? 0,
        exactPathSpecificity,
        hasBodyMatch: r.hasBodyMatch ?? r.textScore > 0,
        hasVector: false,
        hasKeyword: true,
        importance: r.importance,
        triggers: r.triggers,
        projectKey: r.projectKey,
        ...(r.provenance ? { provenance: r.provenance } : {}),
      });
    }
  }

  const temporalDecayConfig = { ...DEFAULT_TEMPORAL_DECAY_CONFIG, ...params.temporalDecay };
  const candidates = Array.from(byId.values()).filter(hasValidProjectAnnotation);
  const keywordScoreOf = (entry: (typeof candidates)[number]) =>
    entry.textScore > 0
      ? entry.rankingScore
      : entry.exactPathSpecificity > 0
        ? 0
        : entry.pathScore;
  const scaleKeywordScore = createKeywordScoreScale(
    candidates.map(keywordScoreOf),
    params.vectorWeight > 0 ? Math.max(0, ...candidates.map((entry) => entry.vectorScore)) : 0,
  );
  const merged = candidates.map((entry) => {
    // Exact specificity already carries path precedence. Keep body scores as
    // the within-tier signal, and use path BM25 only for partial path-only hits.
    const keywordScore = scaleKeywordScore(keywordScoreOf(entry));
    const dropMediaTextSignal =
      entry.hasVector &&
      !entry.hasKeyword &&
      params.vectorWeight > 0 &&
      params.isNonTextMediaPath?.(entry.path) === true;
    const contentScore = dropMediaTextSignal
      ? entry.vectorScore
      : params.vectorWeight * entry.vectorScore + params.textWeight * keywordScore;
    // LIKE recall has no BM25 confidence. Weight its private ranking signal
    // through the same passes, then restore public confidence before selection.
    const lexicalRank = entry.hasBodyMatch && entry.textScore === 0 ? entry.rankingScore : 0;
    // With decay enabled, reserve the lower half of an exact tier for path
    // identity and the upper half for content relevance. This lets recency beat
    // a stale cap-selected content hit. Otherwise retain the established score.
    const rankingScore =
      entry.exactPathSpecificity > 0
        ? temporalDecayConfig.enabled
          ? scoreExactPathTieForTemporalDecay(contentScore)
          : contentScore > 0
            ? contentScore
            : 1
        : contentScore === 0
          ? lexicalRank
          : contentScore;
    return Object.assign(
      {
        ...(params.preserveChunkId ? { chunkId: entry.id } : {}),
        path: entry.path,
        startLine: entry.startLine,
        endLine: entry.endLine,
        score: rankingScore,
        vectorScore: entry.vectorScore,
        textScore: entry.textScore,
        exactPathSpecificity: entry.exactPathSpecificity,
        contentScore,
        lexicalRank,
        snippet: entry.snippet,
        source: entry.source,
        importance: entry.importance,
        triggers: entry.triggers,
        projectKey: entry.projectKey,
      },
      entry.provenance ? { provenance: entry.provenance } : {},
    );
  });

  const activeProjects = prepareActiveProjectKeys(params.activeProjectKeys);
  // OpenClaw #168692 gates on relevance after importance/project weighting,
  // before recency decay and MMR can age or diversify a strong result away.
  const weighted = applyProjectRanking(applyImportanceMultiplier(merged), activeProjects).map(
    (entry) =>
      Object.assign(entry, {
        eligibilityScore:
          entry.exactPathSpecificity > 0
            ? projectScoreMultiplier(entry.projectKey, activeProjects)
            : entry.contentScore === 0
              ? 0
              : entry.score,
      }),
  );
  const decayed = await applyTemporalDecayToHybridResults({
    results: weighted,
    temporalDecay: temporalDecayConfig,
    workspaceDir: params.workspaceDir,
    sessionSourceMtimes: params.sessionSourceMtimes,
    memorySourceMtimes: params.memorySourceMtimes,
    nowMs: params.nowMs,
  });
  const rankable = decayed.map((entry) => {
    // Exact tiers and recall-only LIKE hits keep public confidence; private
    // ranking still carries importance, project affinity, decay and MMR.
    const rankingScore = entry.score;
    return Object.assign(entry, {
      rankingScore,
      score:
        entry.exactPathSpecificity > 0
          ? projectScoreMultiplier(entry.projectKey, activeProjects)
          : entry.contentScore === 0
            ? 0
            : entry.score,
    });
  });
  const compareRankingScores = (a: (typeof rankable)[number], b: (typeof rankable)[number]) =>
    b.rankingScore - a.rankingScore ||
    b.lexicalRank - a.lexicalRank ||
    a.path.localeCompare(b.path) ||
    a.startLine - b.startLine ||
    a.endLine - b.endLine;
  const nonExact = rankable
    .filter((entry) => entry.exactPathSpecificity === 0)
    .toSorted((a, b) => b.score - a.score || compareRankingScores(a, b));

  // Apply MMR re-ranking if enabled
  const mmrConfig = { ...DEFAULT_MMR_CONFIG, ...params.mmr };
  const rerankExactGroup = (entries: typeof rankable) => {
    if (!mmrConfig.enabled) {
      return entries;
    }
    return applyMMRToHybridResults(
      entries.map((entry) => Object.assign(entry, { score: entry.rankingScore })),
      mmrConfig,
    ).map((entry) =>
      Object.assign(entry, {
        score: projectScoreMultiplier(entry.projectKey, activeProjects),
      }),
    );
  };
  const exact = ([3, 2, 1] as const).flatMap((specificity) => {
    const tier = rankable
      .filter((entry) => entry.exactPathSpecificity === specificity)
      .toSorted(compareRankingScores);
    if (temporalDecayConfig.enabled) {
      return rerankExactGroup(tier);
    }
    const contentBacked = tier.filter((entry) => entry.contentScore > 0 || entry.lexicalRank > 0);
    const pathOnly = tier.filter((entry) => !(entry.contentScore > 0) && entry.lexicalRank === 0);
    return rerankExactGroup(contentBacked).concat(rerankExactGroup(pathOnly));
  });
  const ranked = [
    ...exact,
    ...(mmrConfig.enabled ? applyMMRToHybridResults(nonExact, mmrConfig) : nonExact),
  ];

  return ranked.map(
    ({
      exactPathSpecificity: _exactPathSpecificity,
      rankingScore: _rankingScore,
      contentScore: _contentScore,
      lexicalRank: _lexicalRank,
      ...entry
    }) => entry,
  );
}

type HybridResultRange<TSource extends HybridSource = HybridSource> = Pick<
  HybridSearchResult<TSource>,
  "source" | "path" | "startLine" | "endLine" | "chunkId"
>;

function hybridResultRangeKey(entry: HybridResultRange): string {
  if (entry.chunkId !== undefined) return JSON.stringify([entry.source, entry.path, entry.chunkId]);
  return `${entry.source}:${entry.path}:${entry.startLine}:${entry.endLine}`;
}

export function selectHybridSearchResults<TSource extends HybridSource>(params: {
  merged: RankedHybridResult<TSource>[];
  keyword: HybridResultRange<TSource>[];
  vectorCandidates: HybridResultRange<TSource>[];
  maxResults: number;
  minScore: number;
}): HybridSearchResult<TSource>[] {
  const strict = params.merged.filter((entry) => entry.eligibilityScore >= params.minScore);
  const selected = strict.slice(0, params.maxResults);
  if (params.keyword.length === 0 || selected.length === params.maxResults) {
    return selected.map(({ eligibilityScore: _eligibilityScore, ...entry }) => entry);
  }

  const keywordKeys = new Set(params.keyword.map((entry) => hybridResultRangeKey(entry)));
  const isLexicalCandidate = (entry: RankedHybridResult<TSource>) =>
    entry.eligibilityScore >= 0 && keywordKeys.has(hybridResultRangeKey(entry));
  if (strict.length === 0) {
    // Preserve the established all-lexical fallback when every weighted score
    // is below the configured threshold.
    return params.merged
      .filter(isLexicalCandidate)
      .slice(0, params.maxResults)
      .map(({ eligibilityScore: _eligibilityScore, ...entry }) => entry);
  }

  // Strict recall owns the result window. MMR-ranked keyword candidates may use
  // spare capacity, but must never displace a qualifying result. A keyword hit
  // with a completed vector score remains backfillable unless it was in the
  // original vector candidate window.
  const vectorKeys = new Set(params.vectorCandidates.map((entry) => hybridResultRangeKey(entry)));
  const seen = new Set(selected.map((entry) => hybridResultRangeKey(entry)));
  for (const entry of params.merged) {
    if (selected.length === params.maxResults) {
      break;
    }
    const key = hybridResultRangeKey(entry);
    if (
      entry.eligibilityScore < params.minScore &&
      (entry.vectorScore === 0 || !vectorKeys.has(key)) &&
      isLexicalCandidate(entry) &&
      !seen.has(key)
    ) {
      seen.add(key);
      selected.push(entry);
    }
  }
  return selected.map(({ eligibilityScore: _eligibilityScore, ...entry }) => entry);
}
