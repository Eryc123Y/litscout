import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { defineConfig } from "@litscout/core";
import {
  checkRegressionGate,
  evaluateRankings,
  ndcgAtK,
  precisionAtK,
  rankBaselineA,
  rankBaselineB,
  recallAtK,
  runThreeWayBenchmark,
  sanitizeEvalDayRecord,
  type EvalDayRecord,
  type EvalSummary,
} from "@litscout/pipeline/eval/index";
import { tasteCommand, tasteOptions } from "../src/taste-command";
import type { FlowDeps } from "../src/flow-runtime";
import type { FeedApi } from "@litscout/pipeline/api";

function makeDay(
  day: string,
  positives: string[],
  negatives: string[],
): EvalDayRecord {
  const candidates = [
    ...positives.map((id, i) => ({
      paperId: id,
      title: `Stereo Rendering Geometry ${id}`,
      abstract:
        "Differentiable 3D stereo depth estimation with epipolar constraints.",
      topics: ["Stereo"],
      hasCode: true,
      inRadar: i === 0,
      inPick: i > 0,
      rankSort: i + 10,
      triageTier: "tier1" as const,
      triageOrder: i,
    })),
    ...negatives.map((id, i) => ({
      paperId: id,
      title: `LLM Prompt Survey ${id}`,
      abstract:
        "Large language model prompt tuning benchmark without geometry.",
      topics: ["NLP"],
      hasCode: false,
      inRadar: false,
      inPick: false,
      rankSort: i,
      triageTier: "tier3" as const,
      triageOrder: positives.length + i,
    })),
  ];
  const labels = [
    ...positives.map((id, i) => ({
      paperId: id,
      relevance: (i === 0 ? 2 : 1) as 1 | 2,
      skipped: false,
      rescuedFromTier3: false,
      skippedFromTier1: false,
    })),
    ...negatives.map((id) => ({
      paperId: id,
      relevance: 0 as const,
      skipped: true,
      rescuedFromTier3: false,
      skippedFromTier1: false,
    })),
  ];
  return sanitizeEvalDayRecord({ day, candidates, labels });
}

describe("offline 3-way eval & zero-leakage metrics", () => {
  it("strips post-decision fields in sanitizeEvalDayRecord and blocks future leakage in Baseline B", () => {
    const clean = sanitizeEvalDayRecord({
      day: "2026-11-10",
      candidates: [
        {
          paperId: "pap_1",
          title: "Stereo",
          readingState: { library: "to_read" },
          skippedAt: "2026-11-10T01:00:00Z",
        },
      ],
      labels: [
        {
          paperId: "pap_1",
          relevance: 2,
          skipped: false,
          rescuedFromTier3: false,
          skippedFromTier1: false,
        },
      ],
    });
    expect(clean.candidates[0]).not.toHaveProperty("readingState");
    expect(clean.candidates[0]).not.toHaveProperty("skippedAt");

    const futureDay = makeDay("2026-11-11", ["pap_f"], ["pap_fn"]);
    expect(() => rankBaselineB(clean, [futureDay])).toThrow(
      /Zero-leakage violation/,
    );
  });

  it("computes exact Recall@K, Precision@K, NDCG@10, and insufficientSamples flag", () => {
    const labels = new Map([
      [
        "pap_1",
        {
          paperId: "pap_1",
          relevance: 2 as const,
          skipped: false,
          rescuedFromTier3: false,
          skippedFromTier1: false,
        },
      ],
      [
        "pap_2",
        {
          paperId: "pap_2",
          relevance: 1 as const,
          skipped: false,
          rescuedFromTier3: false,
          skippedFromTier1: false,
        },
      ],
      [
        "pap_3",
        {
          paperId: "pap_3",
          relevance: 0 as const,
          skipped: true,
          rescuedFromTier3: false,
          skippedFromTier1: false,
        },
      ],
    ]);
    const ranked = ["pap_3", "pap_1", "pap_2"];
    expect(recallAtK(ranked, labels, 2, 1)).toBeCloseTo(0.5);
    expect(precisionAtK(ranked, labels, 2, 1)).toBeCloseTo(0.5);
    // DCG@3 = 0 + (2^2-1)/log2(3) + (2^1-1)/log2(4) = 3/log2(3) + 1/2
    // IDCG@3 = (2^2-1)/log2(2) + (2^1-1)/log2(3) = 3 + 1/log2(3)
    const expectedDcg = 3 / Math.log2(3) + 1 / Math.log2(4);
    const expectedIdcg = 3 / Math.log2(2) + 1 / Math.log2(3);
    expect(ndcgAtK(ranked, labels, 10)).toBeCloseTo(expectedDcg / expectedIdcg);

    const fewDays = [makeDay("2026-11-01", ["p1"], ["n1"])];
    const fewSummary = evaluateRankings(fewDays, fewDays.map(rankBaselineA));
    expect(fewSummary.insufficientSamples).toBe(true);

    const sevenDays = Array.from({ length: 7 }, (_, i) =>
      makeDay(`2026-11-0${i + 1}`, [`p_${i}`], [`n_${i}`]),
    );
    const fullSummary = evaluateRankings(
      sevenDays,
      sevenDays.map(rankBaselineA),
    );
    expect(fullSummary.insufficientSamples).toBe(false);
  });

  it("runs 3-way benchmark and evaluates regression gate", () => {
    const days = Array.from({ length: 8 }, (_, i) =>
      makeDay(
        `2026-11-0${i + 1}`,
        [`pos_${i}_a`, `pos_${i}_b`],
        [`neg_${i}_a`, `neg_${i}_b`, `neg_${i}_c`],
      ),
    );
    const bench = runThreeWayBenchmark(days);
    expect(bench.candidateC.ndcgAt10).toBeGreaterThanOrEqual(
      bench.baselineA.ndcgAt10,
    );
    expect(bench.baselineB.recallAt5).toBeGreaterThan(0);

    const base: EvalSummary = {
      dayCount: 8,
      labeledDays: 8,
      insufficientSamples: false,
      recallAt5: 0.7,
      recallAt10: 0.9,
      toReadRecallAt5: 0.8,
      toReadRecallAt10: 0.95,
      precisionAt5: 0.5,
      precisionAt10: 0.4,
      ndcgAt10: 0.8,
      tier1SkipRate: 0.1,
      tier3RescueRate: 0.05,
    };
    expect(
      checkRegressionGate(
        base,
        { ...base, ndcgAt10: 0.85, recallAt5: 0.75 },
        { ...base, ndcgAt10: 0.7 },
        { ...base, ndcgAt10: 0.75 },
      ).passed,
    ).toBe(true);
    expect(
      checkRegressionGate(
        base,
        { ...base, ndcgAt10: 0.75 },
        { ...base, ndcgAt10: 0.7 },
        { ...base, ndcgAt10: 0.76 },
      ).passed,
    ).toBe(false);
  });
});

describe("litscout taste CLI", () => {
  it("parses taste export / eval / reflect options", () => {
    expect(
      tasteOptions(["export", "--days", "14", "--out", "d.jsonl"]),
    ).toEqual({
      action: "export",
      days: 14,
      out: "d.jsonl",
    });
    expect(tasteOptions(["eval", "--dataset", "d.jsonl"])).toEqual({
      action: "eval",
      dataset: "d.jsonl",
      out: undefined,
    });
    expect(tasteOptions(["reflect", "--days", "7"])).toEqual({
      action: "reflect",
      days: 7,
      dataset: undefined,
      out: undefined,
    });
    expect(() => tasteOptions(["unknown"])).toThrow();
  });

  it("exports sanitized JSONL, runs eval, and runs reflect without modifying preference-profile.md", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "litscout-taste-"));
    try {
      const profilePath = path.join(dir, "preference-profile.md");
      const originalProfile =
        "# Preference Profile\n- Prefer stereo matching.\n";
      await writeFile(profilePath, originalProfile, "utf8");

      const mockApi = {
        get: vi.fn(async (route: string) => {
          if (route.startsWith("/feed/days?")) {
            return [{ day: "2026-11-17", status: "final" }];
          }
          if (route.startsWith("/feed/days/2026-11-17/full")) {
            return {
              day: "2026-11-17",
              status: "final",
              counts: {},
              items: [
                {
                  paperId: "pap_1",
                  title: "Stereo Paper",
                  abstract: "Stereo matching",
                  authors: [{ name: "A" }],
                  source: "arxiv",
                  topics: ["Stereo"],
                  shortlisted: true,
                  summaries: [
                    {
                      paperId: "pap_1",
                      lang: "en",
                      content: {
                        tldr: "Stereo",
                        motivation: "m",
                        method: "m",
                        result: "r",
                        conclusion: "c",
                      },
                    },
                  ],
                  identifiers: [{ scheme: "arxiv", value: "2611.00001" }],
                  links: [{ kind: "code", url: "https://github.com/a/b" }],
                  readingState: {
                    readAt: null,
                    starred: false,
                    readLater: false,
                    rating: "none",
                    library: "to_read",
                    skippedAt: null,
                  },
                },
              ],
              nextCursor: null,
            };
          }
          if (route.startsWith("/feed/days/2026-11-17/triage")) {
            return {
              day: "2026-11-17",
              items: [
                {
                  paperId: "pap_1",
                  title: "Stereo Paper",
                  authors: [{ name: "A" }],
                  authorCount: 1,
                  source: "arxiv",
                  topics: ["Stereo"],
                  tldr: [],
                  links: [{ kind: "code", url: "https://github.com/a/b" }],
                  reason: "pick",
                  tier: "tier1",
                  isExploration: false,
                  rationale: "Matches stereo",
                },
              ],
              toRead: 1,
              tiered: true,
            };
          }
          return null;
        }),
      } as unknown as FeedApi;

      const config = defineConfig({
        digest: { preferenceProfile: "preference-profile.md" },
      });
      const deps = {
        cwd: dir,
        dir,
        configDir: dir,
        templateDir: dir,
        bundlePath: "",
        print: vi.fn(),
        run: vi.fn(),
        fetch: vi.fn(),
        prompt: vi.fn(),
        isTTY: false,
      } as unknown as FlowDeps;

      const datasetPath = path.join(dir, "eval.jsonl");
      const exported = await tasteCommand(
        ["export", "--days", "30", "--out", "eval.jsonl"],
        mockApi,
        deps,
        config,
      );
      expect(exported).toMatchObject({ status: "exported", days: 1 });
      const rawJsonl = await readFile(datasetPath, "utf8");
      expect(rawJsonl).not.toContain("readingState");

      const evaluated = await tasteCommand(
        ["eval", "--dataset", "eval.jsonl"],
        undefined,
        deps,
        config,
      );
      expect(evaluated).toMatchObject({
        status: "ok",
        baselineA: { insufficientSamples: true },
      });

      const reflected = (await tasteCommand(
        ["reflect", "--days", "7", "--dataset", "eval.jsonl"],
        undefined,
        deps,
        config,
      )) as {
        autoApplied: boolean;
        proposals: unknown[];
      };
      expect(reflected.autoApplied).toBe(false);
      expect(reflected.proposals.length).toBeGreaterThanOrEqual(2);
      expect(await readFile(profilePath, "utf8")).toBe(originalProfile);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
