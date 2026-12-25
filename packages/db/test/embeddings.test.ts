import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import {
  base64Encode,
  DeterministicMockEmbeddingProvider,
  encodeVector,
  normalizePaperText,
  paperTextHash,
} from "@litscout/pipeline/embeddings/index";
import {
  findSimilarPapers,
  getPaperEmbedding,
  getPaperEmbeddingsByIds,
  listPapersNeedingEmbeddings,
  readEmbeddingStats,
  searchByEmbeddingVector,
  upsertPaperEmbeddings,
} from "../src/embeddings";
import { mergeQueries } from "../src/papers";
import { databaseHarness } from "./harness";

describe("paper_embeddings DB storage and semantic search", () => {
  it("upserts idempotently across float32/int8/binary, detects stale text hashes, searches, and merges cleanly", async () => {
    const h = await databaseHarness("d1");
    try {
      const d1 = h.db.$client as unknown as D1Database;
      const provider = new DeterministicMockEmbeddingProvider({
        model: "allenai/specter3-small",
        dimensions: 64,
      });

      const fixturePapers = [
        {
          id: "pap_stereo_1",
          title: "Binocular Stereo Depth Matching with Epipolar Geometry",
          abstract: "Real-time stereo matching and binocular disparity for XR.",
          venue: "CVPR",
          venueKind: "conference",
          inLibrary: true,
        },
        {
          id: "pap_stereo_2",
          title: "Differentiable Epipolar Stereo Disparity for 3D Vision",
          abstract: "Binocular disparity estimation and depth reconstruction.",
          venue: "ICCV",
          venueKind: "conference",
          inLibrary: false,
        },
        {
          id: "pap_llm_1",
          title: "Long-Context Transformer Prompt Compression",
          abstract: "Token pruning for autoregressive language models.",
          venue: "NeurIPS",
          venueKind: "conference",
          inLibrary: true,
        },
        {
          id: "pap_unembedded",
          title: "Unembedded Preprint",
          abstract: null,
          venue: null,
          venueKind: "preprint",
          inLibrary: false,
        },
      ];

      await d1.batch([
        d1.prepare(
          "INSERT INTO feed_days(day,status) VALUES ('2026-12-20','final')",
        ),
        ...fixturePapers.map((p) =>
          d1
            .prepare(
              `INSERT INTO papers(id,title,title_norm,abstract,authors,venue,venue_kind,source)
               VALUES (?1,?2,?3,?4,'[{"name":"A. Author"}]',?5,?6,'arxiv')`,
            )
            .bind(
              p.id,
              p.title,
              p.title.toLowerCase(),
              p.abstract,
              p.venue,
              p.venueKind,
            ),
        ),
        ...fixturePapers.map((p, idx) =>
          d1
            .prepare(
              `INSERT INTO feed_items(day,paper_id,source,rank_in_source,topics,shortlisted)
               VALUES ('2026-12-20',?1,'arxiv',?2,'["Vision"]',1)`,
            )
            .bind(p.id, idx + 1),
        ),
        ...fixturePapers
          .filter((p) => p.inLibrary)
          .map((p) =>
            d1
              .prepare(
                `INSERT INTO library_items(paper_id,status,added_via,added_at)
                 VALUES (?1,'to_read','web','2026-12-20T00:00:00Z')`,
              )
              .bind(p.id),
          ),
      ]);

      // 1. Missing lookup finds all 4 live papers initially and supports libraryOnly + day pagination.
      const missingAll = await listPapersNeedingEmbeddings(d1, {
        modelId: provider.model,
        dims: 64,
        quantType: "float32",
        limit: 2,
      });
      expect(missingAll.items).toHaveLength(2);
      expect(missingAll.nextCursor).toBeTruthy();

      const missingLib = await listPapersNeedingEmbeddings(d1, {
        modelId: provider.model,
        dims: 64,
        quantType: "float32",
        day: "2026-12-20",
        libraryOnly: true,
      });
      expect(missingLib.items.map((i) => i.paperId).sort()).toEqual([
        "pap_llm_1",
        "pap_stereo_1",
      ]);

      // 2. Embed first 3 papers in float32, int8, and binary formats simultaneously (versioned PK).
      const toEmbed = fixturePapers.slice(0, 3);
      const vectors = await provider.embedDocuments(
        toEmbed.map((p) => normalizePaperText(p.title, p.abstract)),
      );

      for (const quantType of ["float32", "int8", "binary"] as const) {
        const batch = toEmbed.map((p, i) => ({
          paperId: p.id,
          modelId: provider.model,
          dims: 64,
          quantType,
          vectorBase64: base64Encode(encodeVector(vectors[i]!, quantType)),
          textHash: paperTextHash(p.title, p.abstract),
        }));
        const firstWrite = await upsertPaperEmbeddings(d1, batch);
        expect(firstWrite.accepted).toBe(3);
        expect(firstWrite.skipped).toBe(0);
        expect(firstWrite.invalid).toEqual([]);
        expect(firstWrite.rowsWritten).toBeGreaterThan(0);

        // Second identical upload is 100% idempotent with zero writes.
        const replay = await upsertPaperEmbeddings(d1, batch);
        expect(replay.accepted).toBe(0);
        expect(replay.skipped).toBe(3);
        expect(replay.rowsWritten).toBe(0);
      }

      // Rejects invalid base64, wrong byte size, and missing paper IDs cleanly.
      const badUpload = await upsertPaperEmbeddings(d1, [
        {
          paperId: "pap_missing",
          modelId: provider.model,
          dims: 64,
          quantType: "float32",
          vectorBase64: base64Encode(encodeVector(vectors[0]!, "float32")),
          textHash: "a".repeat(64),
        },
        {
          paperId: "pap_stereo_1",
          modelId: provider.model,
          dims: 64,
          quantType: "float32",
          vectorBase64: base64Encode(new Uint8Array(4)),
          textHash: "a".repeat(64),
        },
      ]);
      expect(badUpload.accepted).toBe(0);
      expect(badUpload.invalid).toHaveLength(2);

      // 3. Stats and getters work across all stored formats.
      const stats = await readEmbeddingStats(d1, {
        modelId: provider.model,
        dims: 64,
        quantType: "float32",
      });
      expect(stats.totalPapers).toBe(4);
      expect(stats.embeddedCount).toBe(3);
      expect(stats.coverageRatio).toBeCloseTo(0.75, 5);
      expect(stats.models).toHaveLength(3);

      const single = await getPaperEmbedding(d1, "pap_stereo_1", {
        modelId: provider.model,
        dims: 64,
        quantType: "int8",
      });
      expect(single?.vector.length).toBe(64);
      const map = await getPaperEmbeddingsByIds(
        d1,
        ["pap_stereo_1", "pap_llm_1"],
        { modelId: provider.model, dims: 64, quantType: "float32" },
      );
      expect(map.size).toBe(2);

      // 4. Semantic search ranks stereo papers highest for a stereo query across float32, int8, binary.
      const [stereoQuery] = await provider.embedQueries([
        "binocular stereo disparity epipolar depth",
      ]);
      for (const quantType of ["float32", "int8", "binary"] as const) {
        const res = await searchByEmbeddingVector(d1, stereoQuery!, {
          modelId: provider.model,
          dims: 64,
          quantType,
          limit: 5,
        });
        expect(res.items.length).toBe(3);
        expect(["pap_stereo_1", "pap_stereo_2"]).toContain(
          res.items[0]!.paperId,
        );
        expect(res.items[2]!.paperId).toBe("pap_llm_1");
      }

      // libraryOnly and top venue filters narrow hits properly.
      const libSearch = await searchByEmbeddingVector(d1, stereoQuery!, {
        modelId: provider.model,
        dims: 64,
        quantType: "float32",
        libraryOnly: true,
        top: true,
        topVenues: ["CVPR"],
      });
      expect(libSearch.items.map((i) => i.paperId)).toEqual(["pap_stereo_1"]);
      expect(libSearch.items[0]!.inLibrary).toBe(true);

      // 5. Paper-to-paper similar lookup finds pap_stereo_2 for pap_stereo_1.
      const sim = await findSimilarPapers(d1, "pap_stereo_1", {
        modelId: provider.model,
        dims: 64,
        quantType: "float32",
      });
      expect(sim?.hasEmbedding).toBe(true);
      expect(sim?.items[0]?.paperId).toBe("pap_stereo_2");
      expect(sim?.items.map((i) => i.paperId)).not.toContain("pap_stereo_1");

      const unembSim = await findSimilarPapers(d1, "pap_unembedded");
      expect(unembSim).toMatchObject({
        seedPaperId: "pap_unembedded",
        hasEmbedding: false,
        items: [],
      });
      expect(await findSimilarPapers(d1, "pap_does_not_exist")).toBeNull();

      // 6. Updating a paper's abstract triggers stale text_hash detection in listPapersNeedingEmbeddings.
      await d1
        .prepare("UPDATE papers SET abstract=? WHERE id='pap_stereo_1'")
        .bind("Updated abstract with brand new depth method.")
        .run();
      const stale = await listPapersNeedingEmbeddings(d1, {
        modelId: provider.model,
        dims: 64,
        quantType: "float32",
      });
      expect(stale.items.map((i) => i.paperId).sort()).toEqual([
        "pap_stereo_1",
        "pap_unembedded",
      ]);

      // 7. Merging pap_stereo_2 into pap_unembedded transfers embeddings cleanly.
      const queries = mergeQueries("pap_unembedded", "pap_stereo_2");
      for (const q of queries) await h.db.run(q);
      const moved = await h.db.all<{ paper_id: string }>(
        sql`SELECT paper_id FROM paper_embeddings WHERE paper_id='pap_unembedded'`,
      );
      expect(moved.length).toBeGreaterThanOrEqual(3);
    } finally {
      await h.close();
    }
  });

  it("covers empty-DB, invalid-only batch, cursor pagination, auto-model resolution, and venue kind filters", async () => {
    const h = await databaseHarness("d1");
    try {
      const d1 = h.db.$client as unknown as D1Database;
      const provider = new DeterministicMockEmbeddingProvider({
        model: "allenai/specter3-small",
        dimensions: 64,
      });

      // Empty inputs and empty DB paths
      expect(await upsertPaperEmbeddings(d1, [])).toEqual({
        accepted: 0,
        skipped: 0,
        invalid: [],
        rowsWritten: 0,
      });
      const badB64 = await upsertPaperEmbeddings(d1, [
        {
          paperId: "pap_x",
          modelId: provider.model,
          dims: 64,
          quantType: "float32",
          vectorBase64: "!!!invalid-base64!!!",
          textHash: "a".repeat(64),
        },
      ]);
      expect(badB64.invalid).toHaveLength(1);
      expect(
        await getPaperEmbeddingsByIds(d1, [], {
          modelId: provider.model,
          dims: 64,
          quantType: "float32",
        }),
      ).toEqual(new Map());

      const emptyStats = await readEmbeddingStats(d1);
      expect(emptyStats).toEqual({
        totalPapers: 0,
        embeddedCount: 0,
        coverageRatio: 0,
        models: [],
      });

      const [qVec] = await provider.embedQueries(["stereo depth"]);
      const emptySearch = await searchByEmbeddingVector(d1, qVec!);
      expect(emptySearch).toMatchObject({
        items: [],
        modelId: null,
        dims: null,
        quantType: null,
        scanned: 0,
      });

      // Seed 3 papers and paginate missing list via `after` cursor to completion
      await d1.batch([
        d1.prepare(
          `INSERT INTO papers(id,title,title_norm,abstract,authors,venue,venue_kind,source) VALUES
           ('pap_a','Stereo Depth A','stereo depth a','Binocular stereo.','[]','CVPR','conference','arxiv'),
           ('pap_b','Stereo Depth B','stereo depth b','Epipolar matching.','[]',NULL,'preprint','arxiv'),
           ('pap_c','Graph Theory C','graph theory c','Combinatorics.','[]','SODA','conference','arxiv')`,
        ),
        d1.prepare(
          "INSERT INTO library_items(paper_id,status,added_via,added_at) VALUES ('pap_a','to_read','web','2026-12-20T00:00:00Z')",
        ),
      ]);
      const p1 = await listPapersNeedingEmbeddings(d1, {
        modelId: provider.model,
        dims: 64,
        quantType: "float32",
        limit: 2,
      });
      expect(p1.items.map((i) => i.paperId)).toEqual(["pap_c", "pap_b"]);
      expect(p1.nextCursor).toBe("pap_b");
      const p2 = await listPapersNeedingEmbeddings(d1, {
        modelId: provider.model,
        dims: 64,
        quantType: "float32",
        limit: 2,
        after: p1.nextCursor!,
      });
      expect(p2.items.map((i) => i.paperId)).toEqual(["pap_a"]);
      expect(p2.nextCursor).toBeNull();

      // Upload embeddings for pap_a and pap_b; leave pap_c unembedded
      const vecs = await provider.embedDocuments([
        "Stereo Depth A\nBinocular stereo.",
        "Stereo Depth B\nEpipolar matching.",
      ]);
      await upsertPaperEmbeddings(d1, [
        {
          paperId: "pap_a",
          modelId: provider.model,
          dims: 64,
          quantType: "float32",
          vectorBase64: base64Encode(encodeVector(vecs[0]!, "float32")),
          textHash: paperTextHash("Stereo Depth A", "Binocular stereo."),
        },
        {
          paperId: "pap_b",
          modelId: provider.model,
          dims: 64,
          quantType: "float32",
          vectorBase64: base64Encode(encodeVector(vecs[1]!, "float32")),
          textHash: paperTextHash("Stereo Depth B", "Epipolar matching."),
        },
      ]);

      // Unfiltered getPaperEmbedding, readEmbeddingStats without active, auto-resolved search, kind & top filters
      expect((await getPaperEmbedding(d1, "pap_a"))?.modelId).toBe(
        provider.model,
      );
      expect((await readEmbeddingStats(d1)).embeddedCount).toBe(2);

      const autoSearch = await searchByEmbeddingVector(d1, qVec!, {
        modelId: provider.model,
        quantType: "float32",
        kind: "preprint",
      });
      expect(autoSearch.items.map((i) => i.paperId)).toEqual(["pap_b"]);

      const emptyTop = await searchByEmbeddingVector(d1, qVec!, { top: true });
      expect(emptyTop.items).toEqual([]);

      const libSim = await findSimilarPapers(d1, "pap_b", {
        libraryOnly: true,
      });
      expect(libSim?.items.map((i) => i.paperId)).toEqual(["pap_a"]);

      const unembWithFilter = await findSimilarPapers(d1, "pap_c", {
        modelId: provider.model,
        dims: 64,
        quantType: "float32",
      });
      expect(unembWithFilter).toMatchObject({
        hasEmbedding: false,
        modelId: provider.model,
        dims: 64,
        quantType: "float32",
        items: [],
      });
    } finally {
      await h.close();
    }
  });
});
