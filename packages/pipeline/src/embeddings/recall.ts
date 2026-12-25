/**
 * Stage 1 Hybrid Recall Funnel (Issue #16 Phase 2).
 *
 * Preserves existing keyword/regex topic matches as a guaranteed recall floor
 * and unions top-K semantically similar papers against topic descriptions,
 * working-paper abstracts, and positive exemplars. Any embedding provider
 * failure degrades cleanly to the keyword-only floor with a structured warning.
 */
import { topicsFor, type Topic } from "../topics";
import type { EmbeddingProvider, PaperEmbeddingInput } from "./types";
import { cosineSimilarity, normalizePaperText } from "./vectors";

export interface HybridRecallOptions {
  readonly topK: number;
  readonly minScore: number;
  readonly maxCandidates: number;
  /** Additional prototype texts (working paper abstracts, positive exemplars). */
  readonly prototypes?: readonly string[];
  /** Optional cached document vectors keyed by paperId to avoid re-embedding. */
  readonly precomputedVectors?: ReadonlyMap<string, Float32Array>;
  readonly warn?: (message: string) => void;
}

export interface HybridRecallResult<T extends PaperEmbeddingInput> {
  readonly combined: T[];
  readonly keywordMatchedIds: string[];
  readonly semanticAddedIds: string[];
  readonly scoresByPaper: ReadonlyMap<string, number>;
  readonly degraded: boolean;
  readonly warning?: string;
}

/**
 * Run Stage 1 hybrid recall (Keyword/Regex UNION Semantic Top-K) with bounded
 * candidate cap and guaranteed graceful fallback to keyword-only matching.
 */
export async function hybridSemanticRecall<T extends PaperEmbeddingInput>(
  papers: readonly T[],
  topics: readonly Topic[],
  provider: EmbeddingProvider | null | undefined,
  options: HybridRecallOptions,
): Promise<HybridRecallResult<T>> {
  // 1. Keyword/regex recall floor always runs first.
  const keywordMatched: T[] = [];
  const keywordSet = new Set<string>();
  const nonKeyword: T[] = [];

  for (const paper of papers) {
    const matched = topicsFor(
      { title: paper.title, summary: paper.abstract ?? "" },
      topics,
    );
    if (matched.length > 0) {
      keywordMatched.push(paper);
      keywordSet.add(paper.paperId);
    } else {
      nonKeyword.push(paper);
    }
  }

  const prototypeTexts = [
    ...topics.map((t) =>
      t.keywords.length ? `${t.name}: ${t.keywords.join(", ")}` : t.name,
    ),
    ...(options.prototypes ?? []).map((p) => p.trim()).filter(Boolean),
  ];

  if (!provider || nonKeyword.length === 0 || prototypeTexts.length === 0) {
    return {
      combined: keywordMatched,
      keywordMatchedIds: keywordMatched.map((p) => p.paperId),
      semanticAddedIds: [],
      scoresByPaper: new Map(),
      degraded: false,
    };
  }

  // 2. Embed prototypes and any uncached non-keyword papers; degrade on failure.
  try {
    const prototypeVectors = await provider.embedDocuments(prototypeTexts);
    const missingPapers = nonKeyword.filter(
      (p) => !options.precomputedVectors?.has(p.paperId),
    );
    const missingVectors = missingPapers.length
      ? await provider.embedDocuments(
          missingPapers.map((p) => normalizePaperText(p.title, p.abstract)),
        )
      : [];
    const vectorByPaper = new Map<string, Float32Array>(
      options.precomputedVectors ?? [],
    );
    for (let i = 0; i < missingPapers.length; i++) {
      vectorByPaper.set(missingPapers[i]!.paperId, missingVectors[i]!);
    }

    const scored: { paper: T; score: number }[] = [];
    const scoresByPaper = new Map<string, number>();
    for (const paper of nonKeyword) {
      const vec = vectorByPaper.get(paper.paperId);
      if (!vec) continue;
      let best = -1;
      for (const proto of prototypeVectors) {
        const sim = cosineSimilarity(vec, proto);
        if (sim > best) best = sim;
      }
      scoresByPaper.set(paper.paperId, best);
      if (best >= options.minScore) {
        scored.push({ paper, score: best });
      }
    }

    scored.sort(
      (a, b) =>
        b.score - a.score || a.paper.paperId.localeCompare(b.paper.paperId),
    );
    const remainingBudget = Math.max(
      0,
      options.maxCandidates - keywordMatched.length,
    );
    const semanticAllowance = Math.min(options.topK, remainingBudget);
    const semanticAdded = scored
      .slice(0, semanticAllowance)
      .map((entry) => entry.paper);

    return {
      combined: [...keywordMatched, ...semanticAdded],
      keywordMatchedIds: keywordMatched.map((p) => p.paperId),
      semanticAddedIds: semanticAdded.map((p) => p.paperId),
      scoresByPaper,
      degraded: false,
    };
  } catch (error) {
    const warning =
      "Semantic recall unavailable; falling back to keyword-only matching: " +
      (error instanceof Error ? error.message : String(error));
    options.warn?.(warning);
    return {
      combined: keywordMatched,
      keywordMatchedIds: keywordMatched.map((p) => p.paperId),
      semanticAddedIds: [],
      scoresByPaper: new Map(),
      degraded: true,
      warning,
    };
  }
}
