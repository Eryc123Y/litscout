import { describe, expect, it, vi } from "vitest";
import {
  base64Decode,
  base64Encode,
  cosineSimilarity,
  createEmbeddingProvider,
  decodeVector,
  DeterministicMockEmbeddingProvider,
  EmbeddingProviderError,
  encodeVector,
  expectedByteLength,
  hammingSimilarity,
  hybridSemanticRecall,
  normalizePaperText,
  OpenAICompatibleEmbeddingProvider,
  paperTextHash,
  rankSemanticTaste,
  resolveEmbeddingsUrl,
  toUint8Array,
  truncateAndNormalize,
} from "../src/embeddings/index";
import {
  evaluateRankings,
  isJudgedLabel,
  ndcgAtK,
  rankBaselineB,
  rankCandidateD,
  runThreeWayBenchmark,
  sanitizeEvalDayRecord,
  type EvalDayRecord,
} from "../src/eval/index";
import { defineConfig } from "@litscout/core";
import { dailyFetch } from "../src/daily";
import type { FeedApi } from "../src/api";

describe("embedding vector encoding and math", () => {
  it("normalizes paper text and produces stable SHA-256 content hashes", () => {
    expect(
      normalizePaperText("  Stereo   Depth  ", "  Epipolar\n\tmatching. "),
    ).toBe("Stereo Depth\nEpipolar matching.");
    expect(normalizePaperText("Title Only", null)).toBe("Title Only");
    expect(paperTextHash("Stereo   Depth", "Line 1\nLine 2")).toBe(
      paperTextHash("Stereo Depth", "Line 1   Line 2"),
    );
    expect(paperTextHash("Stereo Depth", "A")).not.toBe(
      paperTextHash("Stereo Depth", "B"),
    );
  });

  it("supports Matryoshka truncation and L2 renormalization with validation", () => {
    const vec = truncateAndNormalize([3, 4, 100, 200], 2);
    expect(vec.length).toBe(2);
    expect(vec[0]).toBeCloseTo(0.6, 5);
    expect(vec[1]).toBeCloseTo(0.8, 5);
    expect(cosineSimilarity(vec, vec)).toBeCloseTo(1.0, 5);

    const zero = truncateAndNormalize([0, 0, 0], 3);
    expect(cosineSimilarity(zero, zero)).toBe(0);

    expect(() => truncateAndNormalize([], 1)).toThrow(/empty/);
    expect(() => truncateAndNormalize([1, 2], 4)).toThrow(/Cannot truncate/);
    expect(() => truncateAndNormalize([1, Number.NaN], 2)).toThrow(
      /Non-finite/,
    );
  });

  it("round-trips float32, int8, and 1-bit binary compact encodings accurately", () => {
    const raw = Array.from({ length: 64 }, (_, i) => Math.sin(i * 0.37) * 0.9);
    const unit = truncateAndNormalize(raw, 64);

    // float32: 4 * 64 = 256 bytes
    const f32Bytes = encodeVector(unit, "float32");
    expect(f32Bytes.byteLength).toBe(expectedByteLength(64, "float32"));
    expect(f32Bytes.byteLength).toBe(256);
    const f32Dec = decodeVector(f32Bytes, 64, "float32");
    expect(cosineSimilarity(unit, f32Dec)).toBeGreaterThan(0.99999);

    // int8: 4 + 64 = 68 bytes
    const i8Bytes = encodeVector(unit, "int8");
    expect(i8Bytes.byteLength).toBe(expectedByteLength(64, "int8"));
    expect(i8Bytes.byteLength).toBe(68);
    const i8Dec = decodeVector(i8Bytes, 64, "int8");
    expect(cosineSimilarity(unit, i8Dec)).toBeGreaterThan(0.999);

    // binary: 64 / 8 = 8 bytes
    const binBytes = encodeVector(unit, "binary");
    expect(binBytes.byteLength).toBe(expectedByteLength(64, "binary"));
    expect(binBytes.byteLength).toBe(8);
    expect(hammingSimilarity(binBytes, binBytes, 64)).toBeCloseTo(1.0, 5);
    const binDec = decodeVector(binBytes, 64, "binary");
    expect(cosineSimilarity(unit, binDec)).toBeGreaterThan(0.75);

    // Zero vector int8 decode stays finite
    const zeroInt8 = encodeVector(new Float32Array(16), "int8");
    expect([...decodeVector(zeroInt8, 16, "int8")]).toEqual(
      new Array(16).fill(0),
    );

    // Base64 & toUint8Array conversions (SQLite Buffer / D1 number[] / ArrayBuffer)
    const b64 = base64Encode(f32Bytes);
    expect(base64Decode(b64)).toEqual(f32Bytes);
    expect(toUint8Array([...f32Bytes])).toEqual(f32Bytes);
    expect(toUint8Array(f32Bytes.buffer)).toEqual(f32Bytes);
    expect(toUint8Array(new DataView(f32Bytes.buffer))).toEqual(f32Bytes);
    expect(toUint8Array(b64)).toEqual(f32Bytes);
    expect(() => toUint8Array(12345)).toThrow(/Unsupported/);
    expect(() => decodeVector(new Uint8Array(3), 16, "float32")).toThrow(
      /Expected 64 bytes/,
    );
    expect(() => expectedByteLength(10, "binary")).toThrow(/divisible by 8/);
  });
});

describe("OpenAICompatibleEmbeddingProvider", () => {
  it("resolves URLs, sends unprefixed docs vs prefixed queries, batches, and reorders out-of-order responses", async () => {
    expect(resolveEmbeddingsUrl("http://127.0.0.1:8080/v1/")).toBe(
      "http://127.0.0.1:8080/v1/embeddings",
    );
    expect(resolveEmbeddingsUrl("http://127.0.0.1:8080/v1/embeddings")).toBe(
      "http://127.0.0.1:8080/v1/embeddings",
    );

    const calls: {
      url: string;
      body: { input: string[]; dimensions: number };
      auth: string | null;
    }[] = [];
    const fetchImpl = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          input: string[];
          dimensions: number;
        };
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(input),
          body,
          auth: headers.get("authorization"),
        });
        // Return 8-dim vectors out of order to test index sorting + Matryoshka truncation to 4 dims.
        const data = body.input
          .map((_, idx) => ({
            index: idx,
            embedding: [idx + 1, 2, 3, 4, 5, 6, 7, 8],
          }))
          .reverse();
        return Response.json({ object: "list", data });
      },
    ) as unknown as typeof fetch;

    const provider = new OpenAICompatibleEmbeddingProvider({
      baseUrl: "http://127.0.0.1:8080/v1",
      model: "allenai/specter3-small",
      dimensions: 4,
      batchSize: 2,
      apiKey: "tok_secret_value",
      queryInstruction: "Instruct: Find papers\nQuery: ",
      fetchImpl,
      sleep: async () => {},
    });

    const docVecs = await provider.embedDocuments(["Doc A", "Doc B", "Doc C"]);
    expect(docVecs).toHaveLength(3);
    expect(docVecs[0]!.length).toBe(4);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body.input).toEqual(["Doc A", "Doc B"]);
    expect(calls[1]!.body.input).toEqual(["Doc C"]);
    expect(calls[0]!.auth).toBe("Bearer tok_secret_value");

    const queryVecs = await provider.embedQueries(["stereo depth"]);
    expect(queryVecs).toHaveLength(1);
    expect(calls[2]!.body.input).toEqual([
      "Instruct: Find papers\nQuery: stereo depth",
    ]);

    const health = await provider.healthCheck();
    expect(health.ok).toBe(true);
  });

  it("retries transient 429/503 errors, refuses to retry 401, and never leaks apiKey", async () => {
    let attempts = 0;
    const fetchRetry = vi.fn(async () => {
      attempts++;
      if (attempts === 1) {
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "0" },
        });
      }
      if (attempts === 2) {
        return new Response("upstream error", { status: 503 });
      }
      return Response.json({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
    }) as unknown as typeof fetch;

    const provider = new OpenAICompatibleEmbeddingProvider({
      baseUrl: "http://127.0.0.1:8080/v1",
      model: "allenai/specter3-small",
      dimensions: 4,
      maxRetries: 2,
      fetchImpl: fetchRetry,
      sleep: async () => {},
    });
    const res = await provider.embedDocuments(["hello"]);
    expect(res).toHaveLength(1);
    expect(attempts).toBe(3);

    const authFailFetch = vi.fn(
      async () => new Response("invalid bearer SUPER_SECRET", { status: 401 }),
    ) as unknown as typeof fetch;
    const authProvider = new OpenAICompatibleEmbeddingProvider({
      baseUrl: "https://api.example.com/v1",
      model: "allenai/specter3-small",
      dimensions: 4,
      apiKey: "SUPER_SECRET",
      maxRetries: 3,
      fetchImpl: authFailFetch,
      sleep: async () => {},
    });
    await expect(authProvider.embedDocuments(["hello"])).rejects.toThrow(
      EmbeddingProviderError,
    );
    expect(authFailFetch).toHaveBeenCalledTimes(1);
    const probe = await authProvider.healthCheck();
    expect(probe.ok).toBe(false);
    expect(probe.error).not.toContain("SUPER_SECRET");

    const disabledCfg = defineConfig({});
    expect(createEmbeddingProvider(disabledCfg.embeddings)).toBeNull();
  });
});

describe("hybridSemanticRecall, Gate 0 label hygiene, and Candidate D taste ranker", () => {
  it("preserves keyword floor, adds semantic top-K within cap, and degrades cleanly on failure", async () => {
    const provider = new DeterministicMockEmbeddingProvider({ dimensions: 64 });
    const topics = [
      { name: "Stereo Vision", keywords: ["stereo matching", "epipolar"] },
    ];
    const papers = [
      {
        paperId: "pap_kw",
        title: "Fast Stereo Matching with Epipolar Constraints",
        abstract: "Real-time binocular disparity estimation.",
      },
      {
        paperId: "pap_sem",
        title: "Binocular Disparity Estimation via Cost Volume Geometry",
        abstract: "Left-right camera disparity and multi-view binocular depth.",
      },
      {
        paperId: "pap_noise",
        title: "Quantum Chemistry Lattice Vibrations",
        abstract: "Phonon band structure in crystalline metals.",
      },
    ];

    const result = await hybridSemanticRecall(papers, topics, provider, {
      topK: 5,
      minScore: 0.15,
      maxCandidates: 2,
      prototypes: ["binocular disparity estimation multi-view depth geometry"],
    });
    expect(result.degraded).toBe(false);
    expect(result.keywordMatchedIds).toEqual(["pap_kw"]);
    expect(result.semanticAddedIds).toEqual(["pap_sem"]);
    expect(result.combined.map((p) => p.paperId)).toEqual([
      "pap_kw",
      "pap_sem",
    ]);

    // Provider outage falls back cleanly to keyword floor.
    const warn = vi.fn();
    const brokenProvider = {
      model: "broken",
      dimensions: 64,
      quantization: "float32" as const,
      queryInstruction: "",
      embedDocuments: vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
      embedQueries: vi.fn(async () => []),
    };
    const degraded = await hybridSemanticRecall(
      papers,
      topics,
      brokenProvider,
      { topK: 5, minScore: 0.1, maxCandidates: 10, warn },
    );
    expect(degraded.degraded).toBe(true);
    expect(degraded.keywordMatchedIds).toEqual(["pap_kw"]);
    expect(degraded.semanticAddedIds).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("separates unjudged from explicit negatives (Gate 0), tracks Save recall & Skip FP@5, and evaluates Candidate D", async () => {
    const provider = new DeterministicMockEmbeddingProvider({ dimensions: 64 });
    const makeRecord = (day: string, suffix: string): EvalDayRecord =>
      sanitizeEvalDayRecord({
        day,
        candidates: [
          {
            paperId: `pap_tr_${suffix}`,
            title: `Binocular Stereo Depth Reconstruction ${suffix}`,
            abstract:
              "Differentiable stereo epipolar depth estimation for XR headsets.",
            topics: ["Vision"],
            rankSort: 3,
          },
          {
            paperId: `pap_sv_${suffix}`,
            title: `Multi-View Radiance Field Rendering ${suffix}`,
            abstract:
              "Neural stereo view synthesis and camera pose calibration.",
            topics: ["Vision"],
            rankSort: 2,
          },
          {
            paperId: `pap_unjudged_${suffix}`,
            title: `Binocular Stereo Camera Geometry ${suffix}`,
            abstract: "Stereo epipolar calibration benchmark left unreviewed.",
            topics: ["Vision"],
            rankSort: 1,
          },
          {
            paperId: `pap_skip_${suffix}`,
            title: `Financial Time Series Prompting ${suffix}`,
            abstract: "Stock market forecasting with prompt templates.",
            topics: ["Finance"],
            rankSort: 0,
          },
        ],
        labels: [
          {
            paperId: `pap_tr_${suffix}`,
            relevance: 2,
            skipped: false,
            judged: true,
            labelSource: "human",
            rescuedFromTier3: false,
            skippedFromTier1: false,
          },
          {
            paperId: `pap_sv_${suffix}`,
            relevance: 1,
            skipped: false,
            judged: true,
            labelSource: "human",
            rescuedFromTier3: false,
            skippedFromTier1: false,
          },
          {
            paperId: `pap_unjudged_${suffix}`,
            relevance: 0,
            skipped: false,
            judged: false,
            labelSource: "unknown",
            rescuedFromTier3: false,
            skippedFromTier1: false,
          },
          {
            paperId: `pap_skip_${suffix}`,
            relevance: 0,
            skipped: true,
            judged: true,
            labelSource: "human",
            rescuedFromTier3: false,
            skippedFromTier1: false,
          },
        ],
      });

    const days = Array.from({ length: 8 }, (_, i) =>
      makeRecord(`2026-11-${String(i + 1).padStart(2, "0")}`, `d${i}`),
    );
    const allCandidates = days.flatMap((d) => d.candidates);
    const vecs = await provider.embedDocuments(
      allCandidates.map((c) => normalizePaperText(c.title, c.abstract)),
    );
    const embeddingMap = new Map<string, Float32Array>();
    allCandidates.forEach((c, idx) => embeddingMap.set(c.paperId, vecs[idx]!));

    // Verify Gate 0 unjudged helper and judged-only NDCG
    expect(isJudgedLabel(days[0]!.labels[2])).toBe(false);
    expect(isJudgedLabel(days[0]!.labels[3])).toBe(true);
    const labelMap = new Map(days[0]!.labels.map((l) => [l.paperId, l]));
    // Placing unjudged at slot 0 reduces all-candidate NDCG, while judged-only ignores it.
    const rankedWithUnjudgedFirst = [
      "pap_unjudged_d0",
      "pap_tr_d0",
      "pap_sv_d0",
      "pap_skip_d0",
    ];
    expect(
      ndcgAtK(rankedWithUnjudgedFirst, labelMap, 10, { judgedOnly: true }),
    ).toBeCloseTo(1.0, 5);
    expect(ndcgAtK(rankedWithUnjudgedFirst, labelMap, 10)).toBeLessThan(1.0);

    // Baseline B skips unjudged stereo paper instead of penalizing stereo words as negative.
    const baseB = rankBaselineB(days[7]!, days.slice(0, 7));
    expect(baseB.rankedIds.indexOf("pap_tr_d7")).toBeLessThan(
      baseB.rankedIds.indexOf("pap_skip_d7"),
    );

    // Candidate D Tier-1 prototype mode (< 80 judged examples)
    const tier1 = rankCandidateD(days[7]!, days.slice(0, 7), embeddingMap, {
      linearMinLabeled: 80,
    });
    expect(tier1.mode).toBe("prototype");
    expect(tier1.labeledCount).toBe(21); // 7 days * 3 judged (unjudged excluded!)
    expect(tier1.rankedIds.indexOf("pap_tr_d7")).toBeLessThan(
      tier1.rankedIds.indexOf("pap_skip_d7"),
    );

    // Candidate D Tier-2 linear logistic mode (>= linearMinLabeled)
    const tier2 = rankSemanticTaste(days[7]!, days.slice(0, 7), embeddingMap, {
      linearMinLabeled: 10,
      halfLifeDays: 14,
      l2Lambda: 0.5,
    });
    expect(tier2.mode).toBe("linear");
    expect(tier2.rankedIds[0]).not.toBe("pap_skip_d7");
    expect(tier2.scores.get("pap_tr_d7")!).toBeGreaterThan(
      tier2.scores.get("pap_skip_d7")!,
    );

    // Extreme valid regularization corner (linearMinLabeled: 10, l2Lambda: 100) stays finite and ordered.
    const highReg = rankSemanticTaste(
      days[7]!,
      days.slice(0, 7),
      embeddingMap,
      {
        linearMinLabeled: 10,
        halfLifeDays: 30,
        l2Lambda: 100,
      },
    );
    expect(highReg.mode).toBe("linear");
    for (const value of highReg.scores.values()) {
      expect(Number.isFinite(value)).toBe(true);
    }
    expect(highReg.scores.get("pap_tr_d7")!).toBeGreaterThan(
      highReg.scores.get("pap_skip_d7")!,
    );

    // Strict zero-leakage check
    expect(() => rankSemanticTaste(days[0]!, [days[1]!], embeddingMap)).toThrow(
      /Zero-leakage violation/,
    );

    // 4-way benchmark reports Candidate D + Save recall + Skip FP@5 + judged NDCG
    const bench = runThreeWayBenchmark(days, { embeddings: embeddingMap });
    expect(bench.candidateD).toBeDefined();
    expect(bench.candidateD!.saveRecallAt5).toBeGreaterThan(0);
    expect(bench.candidateD!.ndcgAt10Judged).toBeGreaterThan(0.7);
    expect(bench.candidateD!.skipFpRateAt5).toBeLessThanOrEqual(0.25);

    const evalCheck = evaluateRankings(
      [days[0]!],
      [
        {
          day: days[0]!.day,
          rankedIds: [
            "pap_skip_d0",
            "pap_tr_d0",
            "pap_sv_d0",
            "pap_unjudged_d0",
          ],
        },
      ],
    );
    expect(evalCheck.skipFpRateAt5).toBeCloseTo(0.25, 5);
    expect(evalCheck.saveRecallAt5).toBe(1);
  });

  it("wires opt-in hybrid semantic recall into dailyFetch and degrades cleanly on provider failure", async () => {
    const provider = new DeterministicMockEmbeddingProvider({ dimensions: 64 });
    const topics = [
      { name: "Stereo Vision", keywords: ["stereo matching", "epipolar"] },
    ];
    const makeApi = () => {
      const uploaded: { papers: { key: string; shortlisted: boolean }[] }[] =
        [];
      const api = {
        get: vi.fn(async (route: string) => {
          if (route === "/feed/days" || route.startsWith("/feed/days?"))
            return [];
          if (route.startsWith("/feed/days/")) {
            return {
              day: "2026-12-20",
              status: "crawled",
              counts: { total: 2, sources: { arxiv: 2 } },
              items: [],
              nextCursor: null,
            };
          }
          if (route.startsWith("/sync/cursors")) return null;
          if (route.startsWith("/feed/history"))
            return { items: [], nextCursor: null };
          if (route === "/budget") {
            return {
              day: "2026-12-20",
              used: 0,
              reserved: 0,
              limit: 80_000,
              staleLeasesReleased: 0,
              resetAt: "2026-12-21T00:00:00.000Z",
            };
          }
          return null;
        }),
        write: vi.fn(async (route: string, body: unknown) => {
          if (route === "/ingest/papers") {
            const payload = body as {
              papers: { key: string; shortlisted: boolean }[];
            };
            uploaded.push(payload);
            return {
              papers: payload.papers.map((p) => ({
                key: p.key,
                paperId: `pap_${p.key}`,
              })),
              accepted: payload.papers.length,
              skipped: 0,
              invalid: [],
            };
          }
          return {};
        }),
      } as unknown as FeedApi;
      return { api, uploaded };
    };

    const crawlPapers = [
      {
        key: "kw1",
        title: "Stereo Matching with Epipolar Priors",
        abstract: "Fast binocular disparity.",
        authors: ["A"],
        venue: null,
        venueKind: "preprint" as const,
        year: 2026,
        publishedOn: "2026-12-20",
        categories: ["cs.CV"],
        source: "arxiv",
        identifiers: [{ scheme: "arxiv" as const, value: "2612.00001" }],
        links: [],
        topics: [],
        shortlisted: false,
        rankInSource: 1,
        hfUpvotes: null,
      },
      {
        key: "sem1",
        title: "Binocular Disparity Cost Volume Geometry",
        abstract:
          "Left-right camera multi-view binocular depth reconstruction.",
        authors: ["B"],
        venue: null,
        venueKind: "preprint" as const,
        year: 2026,
        publishedOn: "2026-12-20",
        categories: ["cs.CV"],
        source: "arxiv",
        identifiers: [{ scheme: "arxiv" as const, value: "2612.00002" }],
        links: [],
        topics: [],
        shortlisted: false,
        rankInSource: 2,
        hfUpvotes: null,
      },
    ];
    const crawl = vi.fn(async () => ({
      days: { "2026-12-20": crawlPapers },
      gaps: [],
      cursor: null,
    }));

    // Opt-in enabled: sem1 gets promoted to shortlisted: true alongside kw1.
    const enabledRun = makeApi();
    const res = await dailyFetch("2026-12-20", enabledRun.api, crawl, topics, {
      provider,
      topK: 5,
      minScore: 0.15,
      maxCandidates: 10,
      prototypes: ["binocular disparity multi-view depth geometry"],
    });
    expect(res.status).toBe("crawled");
    const byKey = new Map(
      enabledRun.uploaded
        .flatMap((b) => b.papers)
        .map((p) => [p.key, p.shortlisted]),
    );
    expect(byKey.get("kw1")).toBe(true);
    expect(byKey.get("sem1")).toBe(true);

    // Provider outage degrades cleanly with warning, keeping kw1 shortlisted and sem1 false.
    const brokenRun = makeApi();
    const warn = vi.fn();
    const degraded = await dailyFetch(
      "2026-12-20",
      brokenRun.api,
      crawl,
      topics,
      {
        provider: {
          ...provider,
          embedDocuments: vi.fn(async () => {
            throw new Error("provider timeout");
          }),
          embedQueries: vi.fn(async () => []),
        },
        topK: 5,
        minScore: 0.15,
        maxCandidates: 10,
        warn,
      },
    );
    expect(degraded.status).toBe("crawled");
    expect("warnings" in degraded && degraded.warnings?.length).toBeGreaterThan(
      0,
    );
    expect(warn).toHaveBeenCalledOnce();
    const brokenByKey = new Map(
      brokenRun.uploaded
        .flatMap((b) => b.papers)
        .map((p) => [p.key, p.shortlisted]),
    );
    expect(brokenByKey.get("kw1")).toBe(true);
    expect(brokenByKey.get("sem1")).toBe(false);
  });
});
