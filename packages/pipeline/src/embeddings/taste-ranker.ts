/**
 * Two-tier semantic taste pre-ranker (Issue #16 Phase 1 / Candidate D).
 *
 * Enforces strict temporal zero-leakage (`history.day < target.day`) and Gate 0
 * label hygiene (unjudged papers are strictly excluded from negative training).
 *
 * Tier selection (frozen 2026-12-12 defaults):
 * - `< linearMinLabeled` (default 80) verified labeled items: multi-prototype
 *   cosine similarity combining positive exemplars, static prototypes (topic
 *   descriptions + working paper abstracts), and explicit skip repulsion.
 * - `>= linearMinLabeled` verified labeled items (with both classes present):
 *   time-decayed L2-regularized logistic regression over frozen embeddings.
 */
import {
  isJudgedLabel,
  type EvalDayRecord,
  type EvalLabel,
} from "../eval/dataset";
import type { RankedDay } from "../eval/metrics";
import { cosineSimilarity, truncateAndNormalize } from "./vectors";

export interface SemanticTasteOptions {
  /** Minimum verified judged examples to activate linear logistic model (default 80). */
  readonly linearMinLabeled?: number;
  /** Exponential time-decay half-life in days (default 30). */
  readonly halfLifeDays?: number;
  /** L2 regularization strength for logistic regression (default 1.0). */
  readonly l2Lambda?: number;
  /** Optional static prototype embeddings (topic descriptions, working papers). */
  readonly prototypeVectors?: readonly Float32Array[];
  /** Exclude labels explicitly marked `"automated"` from training (default true). */
  readonly excludeAutomated?: boolean;
}

export interface SemanticTasteResult extends RankedDay {
  readonly mode: "prototype" | "linear";
  readonly labeledCount: number;
  readonly positiveCount: number;
  readonly negativeCount: number;
  readonly scores: ReadonlyMap<string, number>;
}

interface TrainingSample {
  readonly vec: Float32Array;
  readonly positive: boolean;
  readonly weight: number;
}

function dayDiffDays(earlier: string, later: string): number {
  const t0 = Date.parse(`${earlier}T00:00:00Z`);
  const t1 = Date.parse(`${later}T00:00:00Z`);
  return Math.max(0, (t1 - t0) / 86_400_000);
}

function isUsableTrainingLabel(
  label: EvalLabel,
  excludeAutomated: boolean,
): boolean {
  if (!isJudgedLabel(label)) return false;
  if (excludeAutomated && label.labelSource === "automated") return false;
  return true;
}

function weightedCentroid(
  samples: readonly TrainingSample[],
  dims: number,
): Float32Array | null {
  if (samples.length === 0) return null;
  const acc = new Float32Array(dims);
  let totalWeight = 0;
  for (const sample of samples) {
    for (let i = 0; i < dims; i++) {
      acc[i] = acc[i]! + sample.vec[i]! * sample.weight;
    }
    totalWeight += sample.weight;
  }
  if (totalWeight === 0) return null;
  return truncateAndNormalize(acc, dims);
}

/**
 * Deterministic batch gradient descent for class-balanced, time-decayed
 * L2-regularized logistic regression over unit-normalized embeddings.
 */
function fitRegularizedLogistic(
  samples: readonly TrainingSample[],
  dims: number,
  l2Lambda: number,
): { weights: Float32Array; bias: number } {
  const weights = new Float32Array(dims);
  let bias = 0;

  // Balance total positive and negative weight so rare To-read items are not drowned out.
  let posMass = 0;
  let negMass = 0;
  for (const s of samples) {
    if (s.positive) posMass += s.weight;
    else negMass += s.weight;
  }
  const posScale = posMass > 0 ? 0.5 / posMass : 0;
  const negScale = negMass > 0 ? 0.5 / negMass : 0;
  const regFactor = l2Lambda / Math.max(1, samples.length);

  const gradW = new Float32Array(dims);
  // Joint Hessian over (w, b) with normalized weights and unit vectors has
  // Lipschitz bound L <= 0.5 + regFactor; clamp step size so 0 < lr * L <= 1.
  const learningRate = Math.min(1.2, 1 / (0.5 + regFactor));
  const maxIter = 80;

  for (let iter = 0; iter < maxIter; iter++) {
    gradW.fill(0);
    let gradB = 0;
    for (const s of samples) {
      let z = bias;
      for (let i = 0; i < dims; i++) z += weights[i]! * s.vec[i]!;
      const clampedZ = Math.max(-30, Math.min(30, z));
      const pred = 1 / (1 + Math.exp(-clampedZ));
      const target = s.positive ? 1 : 0;
      const sampleWeight = s.weight * (s.positive ? posScale : negScale);
      const err = (pred - target) * sampleWeight;
      gradB += err;
      for (let i = 0; i < dims; i++) {
        gradW[i] = gradW[i]! + err * s.vec[i]!;
      }
    }
    for (let i = 0; i < dims; i++) {
      weights[i] =
        weights[i]! - learningRate * (gradW[i]! + regFactor * weights[i]!);
    }
    bias -= learningRate * gradB;
  }

  return { weights, bias };
}

function scoreLogistic(
  vec: Float32Array,
  model: { weights: Float32Array; bias: number },
): number {
  let z = model.bias;
  for (let i = 0; i < vec.length; i++) z += model.weights[i]! * vec[i]!;
  if (!Number.isFinite(z)) return 0.5;
  const clamped = Math.max(-30, Math.min(30, z));
  return 1 / (1 + Math.exp(-clamped));
}

function scorePrototypeCandidate(
  vec: Float32Array,
  posCentroid: Float32Array | null,
  negCentroid: Float32Array | null,
  prototypes: readonly Float32Array[],
): number {
  const simPos =
    posCentroid && vec.length === posCentroid.length
      ? cosineSimilarity(vec, posCentroid)
      : 0;
  const simNeg =
    negCentroid && vec.length === negCentroid.length
      ? cosineSimilarity(vec, negCentroid)
      : 0;
  let simProto = 0;
  let hasProto = false;
  for (const proto of prototypes) {
    if (proto.length !== vec.length) continue;
    const sim = cosineSimilarity(vec, proto);
    if (!hasProto || sim > simProto) {
      simProto = sim;
      hasProto = true;
    }
  }
  if (posCentroid && hasProto) {
    return 0.65 * simPos + 0.35 * simProto - 0.35 * Math.max(0, simNeg);
  }
  if (posCentroid) return simPos - 0.35 * Math.max(0, simNeg);
  if (hasProto) return simProto - 0.35 * Math.max(0, simNeg);
  return 0;
}

/**
 * Rank a day's candidates using stored frozen embeddings and strictly past
 * judged history (`history.day < day.day`).
 */
export function rankSemanticTaste(
  day: EvalDayRecord,
  historyDays: readonly EvalDayRecord[],
  embeddings: ReadonlyMap<string, Float32Array>,
  options: SemanticTasteOptions = {},
): SemanticTasteResult {
  const linearMinLabeled = options.linearMinLabeled ?? 80;
  const halfLifeDays = options.halfLifeDays ?? 30;
  const l2Lambda = options.l2Lambda ?? 1.0;
  const excludeAutomated = options.excludeAutomated ?? true;
  const prototypes = options.prototypeVectors ?? [];

  // 1. Collect time-decayed judged history samples with strict zero-leakage check.
  const samples: TrainingSample[] = [];
  let dims = prototypes[0]?.length ?? 0;

  for (const h of historyDays) {
    if (h.day >= day.day) {
      throw new Error(
        `Zero-leakage violation: history day ${h.day} >= target day ${day.day}`,
      );
    }
    const ageDays = dayDiffDays(h.day, day.day);
    const decay = 0.5 ** (ageDays / halfLifeDays);
    const labelByPaper = new Map(h.labels.map((l) => [l.paperId, l]));

    for (const candidate of h.candidates) {
      const label = labelByPaper.get(candidate.paperId);
      if (!label || !isUsableTrainingLabel(label, excludeAutomated)) continue;
      const vec = embeddings.get(candidate.paperId);
      if (!vec) continue;
      if (dims === 0) dims = vec.length;
      if (vec.length !== dims) continue;
      const positive = label.relevance >= 1;
      const relevanceBoost =
        label.relevance === 2 ? 1.0 : label.relevance === 1 ? 0.6 : 1.0;
      samples.push({ vec, positive, weight: decay * relevanceBoost });
    }
  }

  const positives = samples.filter((s) => s.positive);
  const negatives = samples.filter((s) => !s.positive);
  const useLinear =
    dims > 0 &&
    samples.length >= linearMinLabeled &&
    positives.length > 0 &&
    negatives.length > 0;
  const mode: "prototype" | "linear" = useLinear ? "linear" : "prototype";

  // 2. Fit either Tier-2 linear logistic model or Tier-1 multi-prototype centroids.
  const linearModel = useLinear
    ? fitRegularizedLogistic(samples, dims, l2Lambda)
    : null;
  const posCentroid =
    !useLinear && dims > 0 ? weightedCentroid(positives, dims) : null;
  const negCentroid =
    !useLinear && dims > 0 ? weightedCentroid(negatives, dims) : null;

  const scores = new Map<string, number>();
  const scored = day.candidates.map((candidate) => {
    const vec = embeddings.get(candidate.paperId);
    const score = !vec
      ? 0
      : linearModel && vec.length === linearModel.weights.length
        ? scoreLogistic(vec, linearModel)
        : scorePrototypeCandidate(vec, posCentroid, negCentroid, prototypes);
    scores.set(candidate.paperId, score);
    return { candidate, score };
  });

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.candidate.rankSort - b.candidate.rankSort ||
      a.candidate.paperId.localeCompare(b.candidate.paperId),
  );

  return {
    day: day.day,
    rankedIds: scored.map((entry) => entry.candidate.paperId),
    mode,
    labeledCount: samples.length,
    positiveCount: positives.length,
    negativeCount: negatives.length,
    scores,
  };
}
