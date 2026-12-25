import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { defineConfig } from "@litscout/core";
import {
  DeterministicMockEmbeddingProvider,
  normalizePaperText,
} from "@litscout/pipeline/embeddings/index";
import type { FeedApi } from "@litscout/pipeline/api";
import { databaseHarness } from "@litscout/db/test/harness";
import {
  findSimilarPapers,
  listPapersNeedingEmbeddings,
  readEmbeddingStats,
  searchByEmbeddingVector,
  upsertPaperEmbeddings,
} from "@litscout/db/embeddings";
import {
  computeSemanticTasteSignals,
  embeddingsCommand,
  embeddingsOptions,
  semanticSearchCommand,
  similarCommand,
  similarOptions,
} from "../src/embeddings-command";
import { parseCommand } from "../src/setup-commands";
import { tasteCommand, tasteOptions } from "../src/taste-command";
import { deploymentVars, webVars } from "../src/web-vars";
import { sourceKeys } from "../src/source-keys";
import type { FlowDeps } from "../src/flow-runtime";
import { addCredential } from "../src/credentials-store";

const mockProvider = new DeterministicMockEmbeddingProvider({
  model: "allenai/specter3-small",
  dimensions: 64,
});

function mockOpenAiFetch(failNext = false) {
  let shouldFail = failNext;
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/embeddings")) {
      if (shouldFail) {
        shouldFail = false;
        return new Response("down", { status: 503 });
      }
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      const vecs = await mockProvider.embedDocuments(body.input);
      return Response.json({
        data: vecs.map((v, index) => ({ index, embedding: Array.from(v) })),
      });
    }
    return new Response("not found", { status: 404 });
  });
}

describe("CLI embeddings commands, search --semantic, similar, and Gate 0 / Candidate D taste eval", () => {
  it("parses embeddings, similar, search --semantic, and taste eval --embeddings options", () => {
    expect(parseCommand(["embeddings", "status"])).toEqual({
      action: "status",
    });
    expect(
      parseCommand([
        "embeddings",
        "backfill",
        "--day",
        "2026-12-20",
        "--limit",
        "50",
        "--library-only",
        "--dry-run",
      ]),
    ).toEqual({
      action: "backfill",
      day: "2026-12-20",
      limit: 50,
      libraryOnly: true,
      dryRun: true,
    });
    expect(
      parseCommand([
        "similar",
        "pap_01JTEST",
        "--limit",
        "5",
        "--library-only",
      ]),
    ).toEqual({
      paperId: "pap_01JTEST",
      limit: 5,
      libraryOnly: true,
    });
    expect(
      parseCommand([
        "search",
        "--semantic",
        "stereo",
        "depth",
        "--limit",
        "8",
        "--library-only",
      ]),
    ).toEqual({
      command: "search",
      semantic: true,
      limit: 8,
      libraryOnly: true,
      query: "stereo depth",
    });
    expect(
      tasteOptions(["eval", "--dataset", "d.jsonl", "--embeddings", "e.jsonl"]),
    ).toEqual({
      action: "eval",
      dataset: "d.jsonl",
      embeddings: "e.jsonl",
      out: undefined,
    });
    expect(() => embeddingsOptions(["unknown"])).toThrow();
    expect(() => similarOptions(["not_a_paper"])).toThrow();
  });

  it("exposes EMBEDDINGS_CONFIG and semanticSearch in deploymentVars only when enabled", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "litscout-vars-"));
    try {
      await writeFile(path.join(dir, "venues.json"), "[]", "utf8");
      const disabled = defineConfig({});
      expect(webVars(disabled).INSTANCE_CONFIG).not.toContain("semanticSearch");
      const disabledDeploy = await deploymentVars(disabled, dir);
      expect("EMBEDDINGS_CONFIG" in disabledDeploy).toBe(false);

      const loopbackEnabled = defineConfig({
        embeddings: {
          enabled: true,
          baseUrl: "http://127.0.0.1:8080/v1",
          dimensions: 64,
        },
      });
      const loopbackInst = JSON.parse(webVars(loopbackEnabled).INSTANCE_CONFIG);
      expect(loopbackInst.similarPapers).toBe(true);
      expect(loopbackInst.semanticSearch).toBeUndefined();

      const remoteEnabled = defineConfig({
        embeddings: {
          enabled: true,
          baseUrl: "https://embeddings.example.com/v1",
          apiKeyEnv: "CUSTOM_EMBED_API_KEY",
          dimensions: 64,
        },
      });
      const remoteInst = JSON.parse(webVars(remoteEnabled).INSTANCE_CONFIG);
      expect(remoteInst.similarPapers).toBe(true);
      expect(remoteInst.semanticSearch).toBe(true);
      const enabledDeploy = await deploymentVars(remoteEnabled, dir);
      expect(JSON.parse(enabledDeploy.EMBEDDINGS_CONFIG!)).toMatchObject({
        enabled: true,
        baseUrl: "https://embeddings.example.com/v1",
        dimensions: 64,
      });

      // sourceKeys maps custom embeddings.apiKeyEnv to Worker secret EMBEDDINGS_API_KEY.
      const keys = await sourceKeys({
        sourceKeyMode: "env",
        embeddingKeyEnv: remoteEnabled.embeddings.apiKeyEnv,
        env: { CUSTOM_EMBED_API_KEY: " synthetic-embed-key " },
        prompt: vi.fn(),
      });
      expect(keys).toEqual({ EMBEDDINGS_API_KEY: "synthetic-embed-key" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("runs incremental backfill against real D1, degrades cleanly on outage, and executes semantic search + similar", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "litscout-cli-emb-"));
    const h = await databaseHarness("d1");
    try {
      const d1 = h.db.$client as unknown as D1Database;
      const endpoint = "https://litscout.example";
      await addCredential(dir, {
        id: "tok_cli",
        name: "test",
        token: "lsk_" + "C".repeat(52),
        url: endpoint,
      });

      await d1.batch([
        d1.prepare(
          "INSERT INTO feed_days(day,status) VALUES ('2026-12-20','final')",
        ),
        d1.prepare(
          `INSERT INTO papers(id,title,title_norm,abstract,authors,source) VALUES
           ('pap_c1','Stereo Epipolar Depth','stereo epipolar depth','Binocular disparity network.','[{"name":"A"}]','arxiv'),
           ('pap_c2','Binocular Camera Calibration','binocular camera calibration','Epipolar stereo rectification.','[{"name":"B"}]','arxiv'),
           ('pap_c3','Compiler Loop Vectorization','compiler loop vectorization','SIMD code generation in LLVM.','[{"name":"C"}]','arxiv')`,
        ),
        d1.prepare(
          `INSERT INTO feed_items(day,paper_id,source,rank_in_source,topics,shortlisted) VALUES
           ('2026-12-20','pap_c1','arxiv',1,'["Vision"]',1),
           ('2026-12-20','pap_c2','arxiv',2,'["Vision"]',1),
           ('2026-12-20','pap_c3','arxiv',3,'["Systems"]',1)`,
        ),
      ]);

      let failEmbeddings = false;
      const fetchImpl = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(String(input));
          if (url.origin === "http://127.0.0.1:8080") {
            if (failEmbeddings) return new Response("down", { status: 503 });
            const body = JSON.parse(String(init?.body)) as { input: string[] };
            const vecs = await mockProvider.embedDocuments(body.input);
            return Response.json({
              data: vecs.map((v, index) => ({
                index,
                embedding: Array.from(v),
              })),
            });
          }
          if (url.pathname === "/api/v1/embeddings/status") {
            const stats = await readEmbeddingStats(d1, {
              modelId: "allenai/specter3-small",
              dims: 64,
              quantType: "float32",
            });
            return Response.json({
              success: true,
              data: {
                enabled: true,
                model: "allenai/specter3-small",
                dimensions: 64,
                quantization: "float32",
                ...stats,
              },
            });
          }
          if (url.pathname === "/api/v1/ingest/embeddings/missing") {
            const data = await listPapersNeedingEmbeddings(d1, {
              modelId: url.searchParams.get("modelId")!,
              dims: Number(url.searchParams.get("dims")),
              quantType: url.searchParams.get("quantType") as "float32",
              limit: Number(url.searchParams.get("limit") ?? 50),
              after: url.searchParams.get("after") ?? undefined,
            });
            return Response.json({ success: true, data });
          }
          if (url.pathname === "/api/v1/ingest/embeddings") {
            const body = JSON.parse(String(init?.body)) as {
              embeddings: Parameters<typeof upsertPaperEmbeddings>[1];
            };
            const data = await upsertPaperEmbeddings(d1, body.embeddings);
            return Response.json({
              success: true,
              data: {
                accepted: data.accepted,
                skipped: data.skipped,
                invalid: data.invalid,
              },
              meta: { rowsWritten: data.rowsWritten },
            });
          }
          if (url.pathname === "/api/v1/budget") {
            return Response.json({
              success: true,
              data: {
                day: "2026-12-20",
                used: 0,
                reserved: 0,
                limit: 80_000,
                staleLeasesReleased: 0,
                resetAt: "2026-12-21T00:00:00.000Z",
              },
            });
          }
          if (url.pathname === "/api/v1/search/semantic") {
            const body = JSON.parse(String(init?.body)) as {
              vector: number[];
              limit?: number;
            };
            const data = await searchByEmbeddingVector(d1, body.vector, {
              modelId: "allenai/specter3-small",
              dims: 64,
              quantType: "float32",
              limit: body.limit,
            });
            return Response.json({ success: true, data });
          }
          if (url.pathname.startsWith("/api/v1/papers/")) {
            const paperId = url.pathname.split("/")[4]!;
            const data = await findSimilarPapers(d1, paperId);
            return Response.json({ success: true, data });
          }
          return new Response("not found", { status: 404 });
        },
      ) as unknown as typeof fetch;

      const warn = vi.fn();
      const deps = {
        cwd: dir,
        dir,
        configDir: dir,
        templateDir: dir,
        bundlePath: "",
        print: vi.fn(),
        run: vi.fn(),
        fetch: fetchImpl,
        prompt: vi.fn(),
        isTTY: false,
        flow: { warn, sleep: async () => {} },
      } as unknown as FlowDeps;

      // 1. Disabled config returns clean no-op without calling fetch.
      const disabledCfg = defineConfig({ instance: { publicUrl: endpoint } });
      const disabledRes = await embeddingsCommand(
        ["backfill"],
        deps,
        disabledCfg,
      );
      expect(disabledRes).toMatchObject({
        data: { status: "disabled" },
        empty: true,
      });

      const enabledCfg = defineConfig({
        instance: { publicUrl: endpoint },
        embeddings: {
          enabled: true,
          baseUrl: "http://127.0.0.1:8080/v1",
          model: "allenai/specter3-small",
          dimensions: 64,
          quantization: "float32",
          batchSize: 2,
          maxRetries: 0,
        },
      });

      // 2. Dry-run reports 3 pending papers without writing.
      const dryRes = await embeddingsCommand(
        ["backfill", "--dry-run"],
        deps,
        enabledCfg,
      );
      expect(dryRes.data).toMatchObject({ status: "dry-run", pending: 3 });

      // 3. Provider failure degrades cleanly.
      failEmbeddings = true;
      const degradedRes = await embeddingsCommand(
        ["backfill"],
        deps,
        enabledCfg,
      );
      expect(degradedRes.data).toMatchObject({
        status: "degraded",
        accepted: 0,
      });
      expect(warn).toHaveBeenCalledOnce();
      failEmbeddings = false;

      // 4. Full backfill embeds all 3 papers; second run reports up-to-date.
      const run1 = await embeddingsCommand(["backfill"], deps, enabledCfg);
      expect(run1.data).toMatchObject({
        status: "ok",
        accepted: 3,
        skipped: 0,
      });
      const run2 = await embeddingsCommand(["backfill"], deps, enabledCfg);
      expect(run2.data).toMatchObject({ status: "up-to-date", pending: 0 });

      // 5. Status reports 100% coverage and healthy provider.
      const status = await embeddingsCommand(["status"], deps, enabledCfg);
      expect(status.data).toMatchObject({
        localEnabled: true,
        provider: { ok: true },
        remote: { embeddedCount: 3, totalPapers: 3, coverageRatio: 1 },
      });

      // 6. CLI semantic search and similar lookup return stereo neighbors first.
      const semRes = await semanticSearchCommand(
        "binocular epipolar stereo",
        { limit: 3, libraryOnly: false },
        deps,
        enabledCfg,
      );
      expect(
        (semRes.data as { items: { paperId: string }[] }).items[0]!.paperId,
      ).toMatch(/^pap_c[12]$/);

      const simRes = await similarCommand(
        ["pap_c1", "--limit", "2"],
        deps,
        enabledCfg,
      );
      expect(
        (simRes.data as { items: { paperId: string }[] }).items[0]!.paperId,
      ).toBe("pap_c2");
    } finally {
      await h.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("evaluates Candidate D via taste eval --embeddings and computes opt-in semantic taste signals for digest", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "litscout-taste-emb-"));
    try {
      const days = ["2026-12-01", "2026-12-02", "2026-12-03"].map(
        (day, idx) => ({
          day,
          candidates: [
            {
              paperId: `pap_pos_${idx}`,
              title: `Binocular Stereo Depth ${idx}`,
              abstract: "Epipolar geometry for XR stereo.",
              topics: ["Vision"],
              rankSort: 2,
            },
            {
              paperId: `pap_neg_${idx}`,
              title: `Compiler Pass Optimization ${idx}`,
              abstract: "Static analysis for LLVM loops.",
              topics: ["Systems"],
              rankSort: 1,
            },
          ],
          labels: [
            {
              paperId: `pap_pos_${idx}`,
              relevance: 2,
              skipped: false,
              judged: true,
              labelSource: "human",
              rescuedFromTier3: false,
              skippedFromTier1: false,
            },
            {
              paperId: `pap_neg_${idx}`,
              relevance: 0,
              skipped: true,
              judged: true,
              labelSource: "human",
              rescuedFromTier3: false,
              skippedFromTier1: false,
            },
          ],
        }),
      );
      const datasetPath = path.join(dir, "taste.jsonl");
      await writeFile(
        datasetPath,
        days.map((d) => JSON.stringify(d)).join("\n") + "\n",
        "utf8",
      );

      const allCands = days.flatMap((d) => d.candidates);
      const vecs = await mockProvider.embedDocuments(
        allCands.map((c) => normalizePaperText(c.title, c.abstract)),
      );
      const embPath = path.join(dir, "embeddings.jsonl");
      await writeFile(
        embPath,
        allCands
          .map((c, idx) =>
            JSON.stringify({
              paperId: c.paperId,
              vector: Array.from(vecs[idx]!),
            }),
          )
          .join("\n") + "\n",
        "utf8",
      );

      const deps = {
        cwd: dir,
        dir,
        configDir: dir,
        templateDir: dir,
        bundlePath: "",
        print: vi.fn(),
        run: vi.fn(),
        fetch: mockOpenAiFetch(),
        prompt: vi.fn(),
        isTTY: false,
        flow: { warn: vi.fn() },
      } as unknown as FlowDeps;

      const evalReport = (await tasteCommand(
        [
          "eval",
          "--dataset",
          "taste.jsonl",
          "--embeddings",
          "embeddings.jsonl",
        ],
        undefined,
        deps,
        defineConfig({}),
      )) as { candidateD?: { ndcgAt10Judged?: number } };
      expect(evalReport.candidateD).toBeDefined();
      expect(evalReport.candidateD!.ndcgAt10Judged).toBeGreaterThan(0.5);

      // computeSemanticTasteSignals returns undefined when tasteRanking is disabled.
      const mockFeedApi = {
        get: vi.fn(async (route: string) => {
          if (route.startsWith("/feed/days?")) {
            return [{ day: "2026-12-01", status: "final" }];
          }
          if (route.startsWith("/feed/days/2026-12-01/full")) {
            return {
              day: "2026-12-01",
              status: "final",
              counts: {},
              items: [
                {
                  paperId: "pap_hist",
                  title: "Stereo Disparity Estimation",
                  abstract: "Epipolar geometry.",
                  authors: [],
                  source: "arxiv",
                  topics: ["Vision"],
                  shortlisted: true,
                  summaries: [],
                  identifiers: [],
                  links: [],
                },
              ],
              nextCursor: null,
            };
          }
          if (route.startsWith("/state")) {
            return {
              items: [
                {
                  paperId: "pap_hist",
                  libraryStatus: "to_read",
                  rating: "none",
                  skippedAt: null,
                },
              ],
            };
          }
          return null;
        }),
      } as unknown as FeedApi;

      const candidates = [
        {
          paperId: "pap_today_stereo",
          title: "Binocular Stereo Epipolar Depth",
          abstract: "Real-time stereo disparity.",
          authors: [],
          source: "arxiv",
          topics: ["Vision"],
          shortlisted: true,
          summaries: [],
          identifiers: [],
          links: [],
        },
        {
          paperId: "pap_today_compiler",
          title: "LLVM Loop Unrolling",
          abstract: "Compiler vectorization.",
          authors: [],
          source: "arxiv",
          topics: ["Systems"],
          shortlisted: true,
          summaries: [],
          identifiers: [],
          links: [],
        },
      ];

      expect(
        await computeSemanticTasteSignals(
          "2026-12-02",
          candidates,
          mockFeedApi,
          deps,
          defineConfig({}),
        ),
      ).toBeUndefined();

      const tasteEnabledCfg = defineConfig({
        topics: [{ name: "Vision", keywords: ["stereo", "epipolar"] }],
        embeddings: {
          enabled: true,
          baseUrl: "http://127.0.0.1:8080/v1",
          dimensions: 64,
          tasteRanking: { enabled: true },
        },
      });
      const signals = await computeSemanticTasteSignals(
        "2026-12-02",
        candidates,
        mockFeedApi,
        deps,
        tasteEnabledCfg,
      );
      expect(signals).toHaveLength(2);
      expect(signals![0]!.paperId).toBe("pap_today_stereo");
      expect(signals![0]!.mode).toBe("prototype");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
