// Chain §5 lane 1b. Body-only slice of OpenClaw manager-search.ts at
// d1ebf36cd054e802bf5c7f8cc46582040069aacb: searchKeyword and its real leaf helpers.
// Function bodies stay upstream's. Imports bind to the vendored leaves; the host
// widens source/filter types for wiki, project and date predicates. Path precedence
// and worker ownership remain outside this synchronous SQLite reader.
// Upstream declares an async function with no awaits. This host keeps its body
// synchronous so the existing connection cannot yield between probes and the
// final metadata read, exposing a forgotten chunk from an earlier probe.
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  normalizeStringEntries,
  normalizeStringEntriesLower,
  uniqueStrings,
} from "../../packages/normalization-core/src/string-normalization.js";
import { truncateUtf16Safe } from "../../packages/normalization-core/src/utf16-slice.js";
import { escapeRegExp } from "../../src/shared/regexp.js";
import {
  bm25RankToScore,
  buildFtsQuery,
  buildMatchQueryFromTerms,
} from "../../extensions/memory-core/src/memory/keyword-query.js";

type MemorySearchRow = {
  id: string;
  path: string;
  start_line: number;
  end_line: number;
  text: string;
  source: string;
};
type SearchRowResult = ReturnType<typeof projectMemorySearchRow>;

// Upstream manager-search-shared.ts:15-29.
function projectMemorySearchRow(row: MemorySearchRow, snippetMaxChars: number, score: number) {
  return {
    id: row.id,
    path: row.path,
    startLine: row.start_line,
    endLine: row.end_line,
    score,
    snippet: truncateUtf16Safe(row.text, snippetMaxChars),
    source: row.source,
  };
}

const FTS_QUERY_TOKEN_RE = /[\p{L}\p{N}_]+/gu;
const NORMALIZED_CONTAINS_SQL_FUNCTION = "openclaw_memory_normalized_contains";

function loadKeywordRowsWithFallback<T>(
  plan: { matchQuery: string | null; substringTerms: string[] },
  loadRows: (matchQuery: string | null, terms: string[]) => T[],
  fallbackTokens: () => string[],
  warning: string,
): { rows: T[]; usedMatch: boolean } {
  if (plan.matchQuery) {
    try {
      return { rows: loadRows(plan.matchQuery, plan.substringTerms), usedMatch: true };
    } catch (error) {
      console.warn(`${warning}: ${String(error)}`);
      return {
        rows: loadRows(null, uniqueStrings([...fallbackTokens(), ...plan.substringTerms])),
        usedMatch: false,
      };
    }
  }
  return { rows: loadRows(null, plan.substringTerms), usedMatch: false };
}

function normalizeSearchTokens(raw: string): string[] {
  return normalizeStringEntriesLower(raw.normalize("NFC").match(FTS_QUERY_TOKEN_RE) ?? []);
}

function literalSearchMatcher(value: string, whole = false): RegExp {
  const literal = escapeRegExp(value.normalize("NFC"));
  return new RegExp(whole ? `^(?:${literal})$` : literal, "iu");
}

function scoreFallbackKeywordResult(params: {
  queryMatchers: Array<{ word: RegExp; substring: RegExp }>;
  path: string;
  text: string;
  ftsScore: number;
}): number {
  const { queryMatchers } = params;
  if (queryMatchers.length === 0) {
    return params.ftsScore;
  }

  const textTokens = normalizeSearchTokens(params.text);
  const textTokenSet = new Set(textTokens);
  const overlap = queryMatchers.filter(({ word }) =>
    textTokens.some((token) => word.test(token)),
  ).length;
  const uniqueQueryOverlap = overlap / queryMatchers.length;
  const density = overlap / Math.max(textTokenSet.size, 1);
  const normalizedPath = params.path.normalize("NFC");
  const pathBoost = queryMatchers.reduce(
    (score, { substring }) => score + (substring.test(normalizedPath) ? 0.18 : 0),
    0,
  );
  const textLengthBoost = Math.min(params.text.length / 160, 0.18);

  const lexicalBoost = uniqueQueryOverlap * 0.45 + density * 0.2 + pathBoost + textLengthBoost;
  // OpenClaw #167004 keeps lexical differences available to hybrid weights and decay.
  return (params.ftsScore + lexicalBoost) / (1 + lexicalBoost);
}

function registerSubstringSqlFunction(db: DatabaseSync, terms: readonly string[]): void {
  // Prepare bound literals once. Unicode ignore-case uses simple folding;
  // lowercasing is contextual and LIKE/upper-lower anchors miss equivalent forms.
  const matchers = new Map(terms.map((term) => [term, literalSearchMatcher(term)]));
  db.function(NORMALIZED_CONTAINS_SQL_FUNCTION, { deterministic: true }, (value, query) =>
    typeof value === "string" && typeof query === "string"
      ? Number(matchers.get(query)?.test(value.normalize("NFC")) === true)
      : 0,
  );
}

function buildSubstringFilter(terms: string[], column: string): string {
  return terms.map(() => ` AND ${NORMALIZED_CONTAINS_SQL_FUNCTION}(${column}, ?) = 1`).join("");
}

function planKeywordSearch(params: {
  query: string;
  ftsTokenizer?: "unicode61" | "trigram";
  includeCombiningMarks?: boolean;
}): { matchQuery: string | null; substringTerms: string[] } {
  if (params.ftsTokenizer !== "trigram") {
    return {
      matchQuery: buildFtsQuery(params.query),
      substringTerms: [],
    };
  }

  const tokenPattern = params.includeCombiningMarks ? /[\p{L}\p{M}\p{N}_]+/gu : FTS_QUERY_TOKEN_RE;
  const tokens = normalizeStringEntries(params.query.match(tokenPattern) ?? []);
  if (tokens.length === 0) {
    return { matchQuery: null, substringTerms: [] };
  }

  const matchTerms: string[] = [];
  const substringTerms: string[] = [];
  for (const token of tokens) {
    // FTS5 MATCH cannot find terms shorter than three Unicode characters.
    if (Array.from(token).length < 3) {
      substringTerms.push(token);
      continue;
    }
    matchTerms.push(token);
  }

  return {
    matchQuery: buildMatchQueryFromTerms(matchTerms),
    substringTerms,
  };
}

export function searchKeyword(params: {
  db: DatabaseSync;
  ftsTable: string;
  query: string;
  ftsTokenizer?: "unicode61" | "trigram";
  limit: number;
  snippetMaxChars: number;
  sourceFilter: { sql: string; params: readonly SQLInputValue[] };
  boostFallbackRanking?: boolean;
  rankingQuery?: string;
  /** Standalone text only, after both strict readers miss. */
  hanOverlap?: "normal" | "empty";
}): Array<SearchRowResult & { textScore: number; hasBodyMatch: true }> {
  if (params.limit <= 0) {
    return [];
  }
  const plan = planKeywordSearch({
    query: params.query,
    ftsTokenizer: params.ftsTokenizer,
  });
  if (!plan.matchQuery && plan.substringTerms.length === 0) {
    return [];
  }

  // Lexical FTS is model-agnostic (issue #48300), but old databases may
  // already contain orphaned FTS rows from prior model-scoped cleanup.
  const liveChunkClause = ` AND EXISTS (SELECT 1 FROM memory_index_chunks c WHERE c.id = ${params.ftsTable}.id)`;
  const loadRows = (
    matchQuery: string | null,
    terms: string[],
  ): Array<MemorySearchRow & { rank: number }> => {
    const filter = buildSubstringFilter(terms, "text");
    if (terms.length > 0) {
      registerSubstringSqlFunction(params.db, terms);
    }
    // Hidden rank lets FTS5 supply score order before LIMIT. Pin its mapping per
    // query so a persisted custom rank cannot change our default BM25 scores.
    const matchClause = matchQuery
      ? `${params.ftsTable} MATCH ? AND ${params.ftsTable}.rank MATCH 'bm25()'`
      : "1=1";
    return params.db
      .prepare(
        `SELECT id, path, source, start_line, end_line, text,\n` +
          `       ${matchQuery ? `${params.ftsTable}.rank` : "0"} AS rank\n` +
          `  FROM ${params.ftsTable}\n` +
          ` WHERE ${matchClause}${filter}${liveChunkClause}${params.sourceFilter.sql}\n` +
          (matchQuery ? ` ORDER BY rank ASC\n` : "") +
          ` LIMIT ?`,
      )
      .all(
        ...(matchQuery ? [matchQuery] : []),
        ...terms,
        ...params.sourceFilter.params,
        params.limit,
      ) as Array<MemorySearchRow & { rank: number }>;
  };

  if (params.hanOverlap) {
    // Quote each generated literal. Keep Latin identifiers whole and bound the
    // FTS expression independently of pasted prompt length. A single matching
    // trigram (or two adjacent ones) is too little evidence to expand recall.
    const terms = new Set<string>();
    for (const match of params.query.toLowerCase().matchAll(/[a-z0-9_]{3,}|(?=(\p{Script=Han}{3}))\p{Script=Han}/gu)) {
      terms.add(match[1] ?? match[0]);
      if (terms.size === 48) break;
    }
    // An identifier and its prefix (e.g. build and buildkit) are one signal.
    const literals = [...terms].filter((term, _, all) => !all.some(other => other !== term && other.includes(term)));
    if (literals.length < 3) return [];
    const phrases = new Set<string>();
    if (params.hanOverlap === "empty") {
      for (const match of params.query.matchAll(/(?=(\p{Script=Han}{4}))\p{Script=Han}/gu)) {
        phrases.add(match[1]!);
        if (phrases.size === 48) break;
      }
    }
    return loadRows(literals.map(term => `"${term}"`).join(" OR "), []).flatMap(row => {
      const text = row.text.toLowerCase();
      if (literals.filter(term => text.includes(term)).length < 3 &&
          ![...phrases].some(phrase => text.includes(phrase))) return [];
      const score = bm25RankToScore(row.rank);
      return [{ ...projectMemorySearchRow(row, params.snippetMaxChars, score), textScore: score, hasBodyMatch: true as const }];
    });
  }
  const { rows, usedMatch } = loadKeywordRowsWithFallback(
    plan,
    loadRows,
    () => normalizeStringEntries(params.query.match(FTS_QUERY_TOKEN_RE) ?? []),
    "memory search: FTS5 MATCH failed, falling back to substring search",
  );

  const queryMatchers = params.boostFallbackRanking
    ? uniqueStrings(normalizeSearchTokens(params.rankingQuery ?? params.query)).map((token) => ({
        word: literalSearchMatcher(token, true),
        substring: literalSearchMatcher(token),
      }))
    : [];
  return rows.map((row) => {
    // Substring fallback only confirms recall — it has no BM25 ranking, so
    // treating it as a perfect text match (textScore = 1) let weak substring
    // hits combine with vectorScore in the hybrid merge and produce spurious
    // finalScore = 1.0 for non-identical content. Score these as a zero text
    // signal so only the vector score contributes to contentScore; boost mode
    // still derives a lexicalBoost from query/text overlap via
    // scoreFallbackKeywordResult below.
    const textScore = usedMatch ? bm25RankToScore(row.rank) : 0;
    const score = params.boostFallbackRanking
      ? scoreFallbackKeywordResult({
          queryMatchers,
          path: row.path,
          text: row.text,
          ftsScore: textScore,
        })
      : textScore;
    return Object.assign(projectMemorySearchRow(row, params.snippetMaxChars, score), {
      textScore,
      hasBodyMatch: true as const,
    });
  });
}
