import {
  isHumanVerifiedLabel,
  type EvalCandidate,
  type EvalDayRecord,
} from "./dataset";
import { evaluateRankings, type EvalSummary, type RankedDay } from "./metrics";
import {
  rankSemanticTaste,
  type SemanticTasteOptions,
  type SemanticTasteResult,
} from "../embeddings/taste-ranker";

const stopwords = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "using",
  "via",
  "are",
  "was",
  "were",
  "have",
  "has",
  "our",
  "can",
  "not",
  "but",
  "all",
  "any",
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2 && !stopwords.has(token));
}

function candidateText(c: EvalCandidate) {
  return `${c.title} ${c.abstract ?? c.tldr}`;
}

export function rankBaselineA(day: EvalDayRecord): RankedDay {
  const sorted = [...day.candidates].sort(
    (a, b) =>
      Number(b.inRadar) - Number(a.inRadar) ||
      Number(b.inPick) - Number(a.inPick) ||
      Number(b.hasCode) - Number(a.hasCode) ||
      a.rankSort - b.rankSort ||
      a.paperId.localeCompare(b.paperId),
  );
  return {
    day: day.day,
    rankedIds: sorted.map((c) => c.paperId),
  };
}

/**
 * Pure-TS TF-IDF centroid cosine similarity + smoothed per-topic keep-rate
 * prior + radar/code indicator, trained strictly on historyDays (< D).
 */
export function rankBaselineB(
  day: EvalDayRecord,
  historyDays: readonly EvalDayRecord[],
): RankedDay {
  const df = new Map<string, number>();
  const posTf = new Map<string, number>();
  const negTf = new Map<string, number>();
  const topicStats = new Map<string, { pos: number; total: number }>();
  let totalTrainDocs = 0;

  for (const h of historyDays) {
    if (h.day >= day.day) {
      throw new Error(
        `Zero-leakage violation: history day ${h.day} >= target day ${day.day}`,
      );
    }
    const labels = new Map(h.labels.map((l) => [l.paperId, l]));
    for (const c of h.candidates) {
      const label = labels.get(c.paperId);
      // Gate 0 label hygiene: skip unjudged/unseen items and automated labels
      // so Baseline B never treats unreviewed papers as negative feedback.
      if (!label || !isHumanVerifiedLabel(label)) continue;
      totalTrainDocs++;
      const tokens = tokenize(candidateText(c));
      const unique = new Set(tokens);
      for (const t of unique) df.set(t, (df.get(t) ?? 0) + 1);
      const target = label.relevance >= 1 ? posTf : negTf;
      for (const t of tokens) target.set(t, (target.get(t) ?? 0) + 1);
      for (const topic of c.topics) {
        const entry = topicStats.get(topic) ?? { pos: 0, total: 0 };
        entry.total++;
        if (label.relevance >= 1) entry.pos++;
        topicStats.set(topic, entry);
      }
    }
  }

  const idf = (term: string) =>
    Math.log((totalTrainDocs + 1) / ((df.get(term) ?? 0) + 1)) + 1;

  const normalize = (tf: Map<string, number>) => {
    const vec = new Map<string, number>();
    let normSq = 0;
    for (const [term, count] of tf) {
      const w = count * idf(term);
      vec.set(term, w);
      normSq += w * w;
    }
    const norm = Math.sqrt(normSq);
    if (norm > 0) {
      for (const [term, w] of vec) vec.set(term, w / norm);
    }
    return vec;
  };

  const posVec = normalize(posTf);
  const negVec = normalize(negTf);

  const cosine = (tokens: string[], centroid: Map<string, number>) => {
    if (!centroid.size || !tokens.length) return 0;
    const tf = new Map<string, number>();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    const docVec = normalize(tf);
    let dot = 0;
    for (const [t, w] of docVec) {
      const cw = centroid.get(t);
      if (cw) dot += w * cw;
    }
    return dot;
  };

  const scored = day.candidates.map((c) => {
    const tokens = tokenize(candidateText(c));
    const simPos = cosine(tokens, posVec);
    const simNeg = cosine(tokens, negVec);
    const priors = c.topics.map((topic) => {
      const s = topicStats.get(topic);
      return s ? (s.pos + 1) / (s.total + 2) : 0.5;
    });
    const topicPrior = priors.length
      ? priors.reduce((a, b) => a + b, 0) / priors.length
      : 0.5;
    const score =
      2.0 * (simPos - 0.5 * simNeg) +
      1.0 * (topicPrior - 0.5) +
      (c.inRadar ? 0.5 : 0) +
      (c.hasCode ? 0.2 : 0);
    return { candidate: c, score };
  });

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.candidate.rankSort - b.candidate.rankSort ||
      a.candidate.paperId.localeCompare(b.candidate.paperId),
  );

  return {
    day: day.day,
    rankedIds: scored.map((s) => s.candidate.paperId),
  };
}

const tierRank = { tier1: 0, tier2: 1, tier3: 2 } as const;

export function rankCandidateC(day: EvalDayRecord): RankedDay {
  const tierByPaper = new Map<string, "tier1" | "tier2" | "tier3">();
  const baseOrder = new Map(
    rankBaselineA(day).rankedIds.map((id, i) => [id, i]),
  );
  const sorted = [...day.candidates].sort((a, b) => {
    const ta = a.triageTier ? tierRank[a.triageTier] : 2;
    const tb = b.triageTier ? tierRank[b.triageTier] : 2;
    if (ta !== tb) return ta - tb;
    const oa = a.triageOrder ?? Infinity;
    const ob = b.triageOrder ?? Infinity;
    if (oa !== ob) return oa - ob;
    return (baseOrder.get(a.paperId) ?? 0) - (baseOrder.get(b.paperId) ?? 0);
  });
  for (const c of sorted) {
    if (c.triageTier) tierByPaper.set(c.paperId, c.triageTier);
  }
  return {
    day: day.day,
    rankedIds: sorted.map((c) => c.paperId),
    tierByPaper,
  };
}

export type ThreeWayBenchmark = {
  baselineA: EvalSummary;
  baselineB: EvalSummary;
  candidateC: EvalSummary;
  /** Optional Candidate D (two-tier scientific embedding taste pre-ranker). */
  candidateD?: EvalSummary;
};

/** Candidate D: two-tier semantic taste pre-ranker over frozen paper embeddings. */
export function rankCandidateD(
  day: EvalDayRecord,
  historyDays: readonly EvalDayRecord[],
  embeddings: ReadonlyMap<string, Float32Array>,
  options: SemanticTasteOptions = {},
): SemanticTasteResult {
  return rankSemanticTaste(day, historyDays, embeddings, options);
}

export function runThreeWayBenchmark(
  days: readonly EvalDayRecord[],
  options: {
    candidateRanker?: (
      day: EvalDayRecord,
      historyDays: readonly EvalDayRecord[],
    ) => RankedDay;
    /** Optional paper embeddings map enabling Candidate D offline evaluation. */
    embeddings?: ReadonlyMap<string, Float32Array>;
    semanticOptions?: SemanticTasteOptions;
  } = {},
): ThreeWayBenchmark {
  const ordered = [...days].sort((a, b) => a.day.localeCompare(b.day));
  const rankingsA: RankedDay[] = [];
  const rankingsB: RankedDay[] = [];
  const rankingsC: RankedDay[] = [];
  const rankingsD: RankedDay[] = [];

  for (let i = 0; i < ordered.length; i++) {
    const day = ordered[i]!;
    const history = ordered.slice(0, i).filter((h) => h.day < day.day);
    rankingsA.push(rankBaselineA(day));
    rankingsB.push(rankBaselineB(day, history));
    rankingsC.push(
      options.candidateRanker
        ? options.candidateRanker(day, history)
        : rankCandidateC(day),
    );
    if (options.embeddings) {
      rankingsD.push(
        rankCandidateD(
          day,
          history,
          options.embeddings,
          options.semanticOptions,
        ),
      );
    }
  }

  return {
    baselineA: evaluateRankings(ordered, rankingsA),
    baselineB: evaluateRankings(ordered, rankingsB),
    candidateC: evaluateRankings(ordered, rankingsC),
    ...(options.embeddings
      ? { candidateD: evaluateRankings(ordered, rankingsD) }
      : {}),
  };
}
