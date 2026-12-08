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
import { databaseHarness } from "@litscout/db/test/harness";
import { readDayPage } from "@litscout/db/bounded-read";
import { listFeedDays } from "@litscout/db/feed";
import { readOperations } from "@litscout/db/feed-read";
import { addLibraryItem } from "@litscout/db/library";
import { readState, recordEvent } from "@litscout/db/library-state";
import { readTriageQueue } from "@litscout/db/triage-read";
import { runCommand } from "../src/setup-commands";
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

    // Zero-decision days are excluded from labeledDays and precision averaging
    const unreviewedDay = sanitizeEvalDayRecord({
      day: "2026-11-20",
      candidates: [
        { paperId: "pap_u1", title: "Unreviewed", topics: ["Vision"] },
      ],
      labels: [
        {
          paperId: "pap_u1",
          relevance: 0,
          skipped: false,
          rescuedFromTier3: false,
          skippedFromTier1: false,
        },
      ],
    });
    const withUnreviewed = evaluateRankings(
      [days[0]!, unreviewedDay],
      [rankBaselineA(days[0]!), rankBaselineA(unreviewedDay)],
    );
    expect(withUnreviewed.labeledDays).toBe(1);
    expect(withUnreviewed.precisionAt5).toBeGreaterThan(0);

    // Baseline A derives tier1/tier3 from its own rankedIds (not candidate.triageTier)
    const misTieredDay = sanitizeEvalDayRecord({
      day: "2026-11-21",
      candidates: [
        {
          paperId: "pap_bad",
          title: "Bad",
          inRadar: true,
          triageTier: "tier3",
        },
        {
          paperId: "pap_good",
          title: "Good",
          inRadar: false,
          triageTier: "tier1",
        },
      ],
      labels: [
        {
          paperId: "pap_bad",
          relevance: 0,
          skipped: true,
          rescuedFromTier3: false,
          skippedFromTier1: false,
        },
        {
          paperId: "pap_good",
          relevance: 2,
          skipped: false,
          rescuedFromTier3: false,
          skippedFromTier1: false,
        },
      ],
    });
    const baseARank = rankBaselineA(misTieredDay);
    const baseAEval = evaluateRankings([misTieredDay], [baseARank]);
    // Baseline A put pap_bad at rank 0 (its tier1), so tier1SkipRate = 0.5 (1 of 2), not 0
    expect(baseAEval.tier1SkipRate).toBe(0.5);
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
          if (route.startsWith("/state")) {
            return {
              items: [
                {
                  paperId: "pap_1",
                  readAt: null,
                  starred: false,
                  readLater: false,
                  rating: "none",
                  libraryRev: 1,
                  libraryStatus: "to_read",
                  skippedAt: null,
                },
              ],
              nextCursor: null,
            };
          }
          if (route.startsWith("/operations")) {
            return { anchors: [] };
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
        gateStatus: string;
        gate: unknown;
        proposals: unknown[];
      };
      expect(reflected.autoApplied).toBe(false);
      expect(reflected.gateStatus).toBe("pending_candidate_eval");
      expect(reflected.gate).toBeNull();
      expect(reflected.proposals).toEqual([]);
      expect(await readFile(profilePath, "utf8")).toBe(originalProfile);

      // Offline `runCommand(["taste", "reflect", "--dataset", ...])` works without config/API
      const out: string[] = [];
      const code = await runCommand(
        ["taste", "reflect", "--dataset", datasetPath, "--json"],
        {
          cwd: dir,
          dir,
          templateDir: dir,
          bundlePath: "",
          print: (msg: string) => out.push(msg),
          run: vi.fn(),
          fetch: vi.fn(),
          prompt: vi.fn(),
          isTTY: false,
        } as unknown as FlowDeps,
      );
      expect(code).toBe(0);
      expect(JSON.parse(out.join("")).data.gateStatus).toBe(
        "pending_candidate_eval",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("exports non-zero labels from real D1 full-feed + /state + /operations and sets triageTier null on legacy tiered:false days", async () => {
    const h = await databaseHarness("d1");
    const dir = await mkdtemp(path.join(tmpdir(), "litscout-taste-d1-"));
    try {
      const d1 = h.db.$client as unknown as D1Database;
      const exportDay = "2026-11-18";
      await d1.batch([
        d1
          .prepare("INSERT INTO feed_days(day,status) VALUES (?,'final')")
          .bind(exportDay),
        d1.prepare(
          "INSERT INTO papers(id,title,title_norm,abstract,authors,source) VALUES ('pap_e1','Saved Paper','saved paper','Abs','[]','arxiv'),('pap_e2','Skipped Paper','skipped paper','Abs','[]','arxiv')",
        ),
        d1
          .prepare(
            "INSERT INTO feed_items(day,paper_id,source,rank_in_source,topics,shortlisted) VALUES (?,'pap_e1','arxiv',1,'[\"Vision\"]',1),(?,'pap_e2','arxiv',2,'[\"Vision\"]',1)",
          )
          .bind(exportDay, exportDay),
        d1
          .prepare(
            "INSERT INTO digests(day,lang,kind,body_md,picks,radar) VALUES (?,'en','daily','Brief','[\"pap_e1\"]','[]')",
          )
          .bind(exportDay),
      ]);
      await addLibraryItem(
        h.db,
        "pap_e1",
        "triage",
        exportDay,
        `${exportDay}T03:00:00Z`,
        "to_read",
      );
      await recordEvent(
        h.db,
        "pap_e2",
        "skip",
        exportDay,
        `${exportDay}T03:01:00Z`,
        "triage",
        { triageTier: "tier1", reasonTag: "off_topic" },
      );

      const d1Api = {
        get: vi.fn(async (route: string) => {
          const url = new URL(route, "https://local");
          if (url.pathname === "/feed/days") {
            return listFeedDays(
              h.db,
              100,
              url.searchParams.get("before") ?? undefined,
            );
          }
          if (url.pathname === `/feed/days/${exportDay}/full`) {
            return readDayPage(
              d1,
              exportDay,
              {
                limit: 50,
                cursor: url.searchParams.get("cursor") ?? undefined,
              },
              false,
              false,
              true,
            );
          }
          if (url.pathname === `/feed/days/${exportDay}/triage`) {
            return readTriageQueue(d1, exportDay, "en");
          }
          if (url.pathname === "/state") {
            return readState(h.db, {
              day: url.searchParams.get("day") ?? exportDay,
              after: url.searchParams.get("after") ?? undefined,
              limit: 100,
            });
          }
          if (url.pathname === "/operations") {
            return readOperations(
              h.db.$client as unknown as D1Database,
              url.searchParams.get("from") ?? exportDay,
              url.searchParams.get("to") ?? exportDay,
              { includeAnchors: true, anchorsLimit: 100 },
            );
          }
          return null;
        }),
      } as unknown as FeedApi;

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
      await tasteCommand(
        ["export", "--days", "10", "--out", "d1-export.jsonl"],
        d1Api,
        deps,
        defineConfig({}),
      );
      const rows = (await readFile(path.join(dir, "d1-export.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as EvalDayRecord);
      expect(rows).toHaveLength(1);
      // Legacy tiered: false day must NOT export synthetic triageTier
      expect(rows[0]!.candidates.every((c) => c.triageTier === null)).toBe(
        true,
      );
      const l1 = rows[0]!.labels.find((l) => l.paperId === "pap_e1");
      const l2 = rows[0]!.labels.find((l) => l.paperId === "pap_e2");
      expect(l1?.relevance).toBe(2);
      expect(l2).toMatchObject({
        relevance: 0,
        skipped: true,
        reasonTag: "off_topic",
      });
    } finally {
      await h.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
