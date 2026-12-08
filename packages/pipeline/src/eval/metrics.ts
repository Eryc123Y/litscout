import type { EvalDayRecord, EvalLabel } from "./dataset";

export type RankedDay = {
  day: string;
  rankedIds: string[];
  tierByPaper?: ReadonlyMap<string, "tier1" | "tier2" | "tier3">;
};

export type EvalSummary = {
  dayCount: number;
  labeledDays: number;
  insufficientSamples: boolean;
  recallAt5: number;
  recallAt10: number;
  toReadRecallAt5: number;
  toReadRecallAt10: number;
  precisionAt5: number;
  precisionAt10: number;
  ndcgAt10: number;
  tier1SkipRate: number;
  tier3RescueRate: number;
};

export type RegressionGateResult = {
  passed: boolean;
  ndcgOk: boolean;
  recallOk: boolean;
  beatsBaselines: boolean;
  ndcgDelta: number;
  recallAt5Delta: number;
};

const mean = (values: readonly number[]) =>
  values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;

export function recallAtK(
  rankedIds: readonly string[],
  labels: ReadonlyMap<string, EvalLabel>,
  k: number,
  minRelevance: 1 | 2 = 1,
): number | null {
  let positives = 0;
  for (const label of labels.values()) {
    if (label.relevance >= minRelevance) positives++;
  }
  if (positives === 0) return null;
  let hits = 0;
  for (const id of rankedIds.slice(0, k)) {
    const label = labels.get(id);
    if (label && label.relevance >= minRelevance) hits++;
  }
  return hits / positives;
}

export function precisionAtK(
  rankedIds: readonly string[],
  labels: ReadonlyMap<string, EvalLabel>,
  k: number,
  minRelevance: 1 | 2 = 1,
): number {
  const top = rankedIds.slice(0, k);
  if (!top.length) return 0;
  let hits = 0;
  for (const id of top) {
    const label = labels.get(id);
    if (label && label.relevance >= minRelevance) hits++;
  }
  return hits / top.length;
}

export function ndcgAtK(
  rankedIds: readonly string[],
  labels: ReadonlyMap<string, EvalLabel>,
  k = 10,
): number | null {
  const idealRels = [...labels.values()]
    .map((l) => l.relevance)
    .sort((a, b) => b - a)
    .slice(0, k);
  const idcg = idealRels.reduce<number>(
    (sum, rel, i) => sum + (2 ** rel - 1) / Math.log2(i + 2),
    0,
  );
  if (idcg === 0) return null;
  const dcg = rankedIds.slice(0, k).reduce((sum, id, i) => {
    const rel = labels.get(id)?.relevance ?? 0;
    return sum + (2 ** rel - 1) / Math.log2(i + 2);
  }, 0);
  return dcg / idcg;
}

export function evaluateRankings(
  days: readonly EvalDayRecord[],
  rankings: readonly RankedDay[],
): EvalSummary {
  const byDay = new Map(rankings.map((r) => [r.day, r]));
  const r5: number[] = [];
  const r10: number[] = [];
  const tr5: number[] = [];
  const tr10: number[] = [];
  const p5: number[] = [];
  const p10: number[] = [];
  const ndcg10: number[] = [];
  let tier1Total = 0;
  let tier1Skipped = 0;
  let tier3Total = 0;
  let tier3Rescued = 0;
  let labeledDays = 0;

  for (const day of days) {
    const ranked = byDay.get(day.day);
    if (!ranked) continue;
    const labels = new Map(day.labels.map((l) => [l.paperId, l]));
    const hasDecision = day.labels.some(
      (l) =>
        l.relevance > 0 ||
        l.skipped ||
        l.skippedFromTier1 ||
        l.rescuedFromTier3,
    );
    if (!hasDecision) continue;
    labeledDays++;

    const rec5 = recallAtK(ranked.rankedIds, labels, 5, 1);
    const rec10 = recallAtK(ranked.rankedIds, labels, 10, 1);
    const toRead5 = recallAtK(ranked.rankedIds, labels, 5, 2);
    const toRead10 = recallAtK(ranked.rankedIds, labels, 10, 2);
    const ndcg = ndcgAtK(ranked.rankedIds, labels, 10);
    if (rec5 !== null) r5.push(rec5);
    if (rec10 !== null) r10.push(rec10);
    if (toRead5 !== null) tr5.push(toRead5);
    if (toRead10 !== null) tr10.push(toRead10);
    if (ndcg !== null) ndcg10.push(ndcg);
    p5.push(precisionAtK(ranked.rankedIds, labels, 5, 1));
    p10.push(precisionAtK(ranked.rankedIds, labels, 10, 1));

    const rankIndex = new Map(ranked.rankedIds.map((id, i) => [id, i]));
    for (const candidate of day.candidates) {
      const idx = rankIndex.get(candidate.paperId);
      const tier =
        ranked.tierByPaper?.get(candidate.paperId) ??
        (idx === undefined
          ? undefined
          : idx < 5
            ? "tier1"
            : idx < 10
              ? "tier2"
              : "tier3");
      const label = labels.get(candidate.paperId);
      if (tier === "tier1") {
        tier1Total++;
        if (label?.skipped || label?.skippedFromTier1) tier1Skipped++;
      } else if (tier === "tier3") {
        tier3Total++;
        if ((label && label.relevance >= 1) || label?.rescuedFromTier3)
          tier3Rescued++;
      }
    }
  }

  return {
    dayCount: days.length,
    labeledDays,
    insufficientSamples: labeledDays < 7,
    recallAt5: mean(r5),
    recallAt10: mean(r10),
    toReadRecallAt5: mean(tr5),
    toReadRecallAt10: mean(tr10),
    precisionAt5: mean(p5),
    precisionAt10: mean(p10),
    ndcgAt10: mean(ndcg10),
    tier1SkipRate: tier1Total ? tier1Skipped / tier1Total : 0,
    tier3RescueRate: tier3Total ? tier3Rescued / tier3Total : 0,
  };
}

export function checkRegressionGate(
  current: EvalSummary,
  candidate: EvalSummary,
  baselineA: EvalSummary,
  baselineB: EvalSummary,
): RegressionGateResult {
  const ndcgDelta = candidate.ndcgAt10 - current.ndcgAt10;
  const recallAt5Delta = candidate.recallAt5 - current.recallAt5;
  const ndcgOk = ndcgDelta >= -0.01;
  const recallOk = recallAt5Delta >= -0.01;
  const beatsBaselines =
    candidate.ndcgAt10 > baselineA.ndcgAt10 &&
    candidate.ndcgAt10 > baselineB.ndcgAt10;
  return {
    passed: ndcgOk && recallOk && beatsBaselines,
    ndcgOk,
    recallOk,
    beatsBaselines,
    ndcgDelta,
    recallAt5Delta,
  };
}
