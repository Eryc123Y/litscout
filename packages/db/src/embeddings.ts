/**
 * Storage, incremental backfill lookup, and exact vector similarity queries
 * over `paper_embeddings` (migration 0029).
 *
 * Uses `IngestDatabase` (D1 / Miniflare compatible) and `toUint8Array` so
 * `BLOB` columns round-trip identically across better-sqlite3 and Cloudflare D1.
 */
import type {
  EmbeddingUploadItem,
  SemanticHit,
  SemanticSearchResponse,
  SimilarPapersResponse,
} from "@litscout/pipeline/embedding-contracts";
import {
  base64Decode,
  cosineSimilarity,
  decodeVector,
  encodeVector,
  expectedByteLength,
  hammingSimilarity,
  paperTextHash,
  toUint8Array,
  truncateAndNormalize,
} from "@litscout/pipeline/embeddings/vectors";
import type { QuantType } from "@litscout/pipeline/embeddings/types";
import type { IngestDatabase } from "./ingest-store";

type Row = Record<string, unknown>;

export interface EmbeddingKeyFilter {
  readonly modelId: string;
  readonly dims: number;
  readonly quantType: QuantType;
}

export interface DecodedPaperEmbedding {
  readonly paperId: string;
  readonly modelId: string;
  readonly dims: number;
  readonly quantType: QuantType;
  readonly vector: Float32Array;
  readonly rawBytes: Uint8Array;
  readonly textHash: string;
  readonly createdAt: string;
}

export interface UpsertEmbeddingsResult {
  readonly accepted: number;
  readonly skipped: number;
  readonly invalid: { paperId: string; reason: string }[];
  readonly rowsWritten: number;
}

/**
 * Idempotently upsert paper embeddings. Rejects malformed vector byte lengths
 * and unknown/deleted papers; skips rows whose `text_hash` and `vector` match.
 */
export async function upsertPaperEmbeddings(
  db: IngestDatabase,
  items: readonly EmbeddingUploadItem[],
): Promise<UpsertEmbeddingsResult> {
  if (items.length === 0) {
    return { accepted: 0, skipped: 0, invalid: [], rowsWritten: 0 };
  }

  const invalid: { paperId: string; reason: string }[] = [];
  const valid: { item: EmbeddingUploadItem; bytes: Uint8Array }[] = [];

  for (const item of items) {
    try {
      const bytes = base64Decode(item.vectorBase64);
      const expected = expectedByteLength(item.dims, item.quantType);
      if (bytes.byteLength !== expected) {
        invalid.push({
          paperId: item.paperId,
          reason: `Expected ${expected} vector bytes, got ${bytes.byteLength}`,
        });
        continue;
      }
      valid.push({ item, bytes });
    } catch {
      invalid.push({ paperId: item.paperId, reason: "Invalid base64 vector" });
    }
  }

  if (valid.length === 0) {
    return { accepted: 0, skipped: 0, invalid, rowsWritten: 0 };
  }

  const uniqueIds = [...new Set(valid.map((v) => v.item.paperId))];
  const existingRows = await db
    .prepare(
      `SELECT id FROM papers WHERE deleted_at IS NULL AND id IN (${uniqueIds.map(() => "?").join(",")})`,
    )
    .bind(...uniqueIds)
    .all<{ id: string }>();
  const liveIds = new Set(existingRows.results.map((r) => r.id));

  const statements: D1PreparedStatement[] = [];
  for (const entry of valid) {
    if (!liveIds.has(entry.item.paperId)) {
      invalid.push({ paperId: entry.item.paperId, reason: "Paper not found" });
      continue;
    }
    statements.push(
      db
        .prepare(
          `INSERT INTO paper_embeddings (paper_id, model_id, dims, quant_type, vector, text_hash)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6)
           ON CONFLICT (paper_id, model_id, dims, quant_type) DO UPDATE SET
             vector = excluded.vector,
             text_hash = excluded.text_hash,
             created_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
           WHERE paper_embeddings.text_hash IS NOT excluded.text_hash
              OR paper_embeddings.vector IS NOT excluded.vector`,
        )
        .bind(
          entry.item.paperId,
          entry.item.modelId,
          entry.item.dims,
          entry.item.quantType,
          entry.bytes,
          entry.item.textHash,
        ),
    );
  }

  if (statements.length === 0) {
    return { accepted: 0, skipped: 0, invalid, rowsWritten: 0 };
  }

  const results = await db.batch(statements);
  let accepted = 0;
  let skipped = 0;
  let rowsWritten = 0;
  for (const res of results) {
    rowsWritten += res.meta.rows_written;
    if (res.meta.changes > 0) accepted++;
    else skipped++;
  }
  return { accepted, skipped, invalid, rowsWritten };
}

/**
 * List live papers missing an embedding (or having a stale `text_hash`) for the
 * requested `(modelId, dims, quantType)` tuple, keyset-paginated by `paper_id`.
 */
export async function listPapersNeedingEmbeddings(
  db: IngestDatabase,
  options: EmbeddingKeyFilter & {
    readonly limit?: number;
    readonly day?: string;
    readonly after?: string;
    readonly libraryOnly?: boolean;
  },
) {
  const limit = Math.max(1, Math.min(100, options.limit ?? 50));
  const scanLimit = Math.min(200, limit * 2);
  const clauses = ["p.deleted_at IS NULL"];
  const params: (string | number)[] = [
    options.modelId,
    options.dims,
    options.quantType,
  ];
  if (options.day) {
    clauses.push(
      "EXISTS(SELECT 1 FROM feed_items f WHERE f.paper_id=p.id AND f.day=?)",
    );
    params.push(options.day);
  }
  if (options.libraryOnly) {
    clauses.push(
      "EXISTS(SELECT 1 FROM library_items l WHERE l.paper_id=p.id AND l.user_id='u_owner' AND l.deleted_at IS NULL)",
    );
  }
  if (options.after) {
    clauses.push("p.id < ?");
    params.push(options.after);
  }

  // Scan newest ULIDs first so routine unfiltered backfills reach newly
  // ingested papers on page 1 instead of traversing older embedded history.
  const { results } = await db
    .prepare(
      `SELECT p.id, p.title, p.abstract, e.text_hash AS stored_text_hash
       FROM papers p
       LEFT JOIN paper_embeddings e
         ON e.paper_id = p.id
        AND e.model_id = ?1
        AND e.dims = ?2
        AND e.quant_type = ?3
       WHERE ${clauses.join(" AND ")}
       ORDER BY p.id DESC
       LIMIT ?`,
    )
    .bind(...params, scanLimit + 1)
    .all<{
      id: string;
      title: string;
      abstract: string | null;
      stored_text_hash: string | null;
    }>();

  const hasMore = results.length > scanLimit;
  const page = results.slice(0, scanLimit);
  const needing: {
    paperId: string;
    title: string;
    abstract: string | null;
    storedTextHash: string | null;
  }[] = [];
  let cursorStopId: string | null = null;

  for (let i = 0; i < page.length; i++) {
    const row = page[i]!;
    const currentHash = paperTextHash(row.title, row.abstract);
    if (row.stored_text_hash !== currentHash) {
      needing.push({
        paperId: row.id,
        title: row.title,
        abstract: row.abstract,
        storedTextHash: row.stored_text_hash,
      });
      if (needing.length >= limit) {
        cursorStopId = i < page.length - 1 || hasMore ? row.id : null;
        break;
      }
    }
  }

  const nextCursor =
    cursorStopId ?? (hasMore && page.length > 0 ? page.at(-1)!.id : null);
  return { items: needing, nextCursor };
}

/** Read one paper's stored embedding, decoding the compact BLOB into Float32Array. */
export async function getPaperEmbedding(
  db: IngestDatabase,
  paperId: string,
  filter?: Partial<EmbeddingKeyFilter>,
): Promise<DecodedPaperEmbedding | null> {
  const clauses = ["paper_id = ?"];
  const params: (string | number)[] = [paperId];
  if (filter?.modelId) {
    clauses.push("model_id = ?");
    params.push(filter.modelId);
  }
  if (filter?.dims !== undefined) {
    clauses.push("dims = ?");
    params.push(filter.dims);
  }
  if (filter?.quantType) {
    clauses.push("quant_type = ?");
    params.push(filter.quantType);
  }
  const row = await db
    .prepare(
      `SELECT paper_id, model_id, dims, quant_type, vector, text_hash, created_at
       FROM paper_embeddings
       WHERE ${clauses.join(" AND ")}
       ORDER BY created_at DESC, model_id ASC
       LIMIT 1`,
    )
    .bind(...params)
    .first<Row>();
  if (!row) return null;
  const dims = Number(row.dims);
  const quantType = String(row.quant_type) as QuantType;
  const rawBytes = toUint8Array(row.vector);
  return {
    paperId: String(row.paper_id),
    modelId: String(row.model_id),
    dims,
    quantType,
    vector: decodeVector(rawBytes, dims, quantType),
    rawBytes,
    textHash: String(row.text_hash),
    createdAt: String(row.created_at),
  };
}

/** Batch load decoded embeddings for a set of paper IDs matching `(modelId, dims, quantType)`. */
export async function getPaperEmbeddingsByIds(
  db: IngestDatabase,
  paperIds: readonly string[],
  filter: EmbeddingKeyFilter,
): Promise<Map<string, Float32Array>> {
  const result = new Map<string, Float32Array>();
  const unique = [...new Set(paperIds)];
  if (unique.length === 0) return result;

  // Chunk IN clauses so SQLite parameter limits stay well within D1 bounds.
  const chunkSize = 80;
  for (let i = 0; i < unique.length; i += chunkSize) {
    const slice = unique.slice(i, i + chunkSize);
    const { results } = await db
      .prepare(
        `SELECT paper_id, vector
         FROM paper_embeddings
         WHERE model_id = ?1 AND dims = ?2 AND quant_type = ?3
           AND paper_id IN (${slice.map(() => "?").join(",")})`,
      )
      .bind(filter.modelId, filter.dims, filter.quantType, ...slice)
      .all<Row>();
    for (const row of results) {
      const rawBytes = toUint8Array(row.vector);
      result.set(
        String(row.paper_id),
        decodeVector(rawBytes, filter.dims, filter.quantType),
      );
    }
  }
  return result;
}

/** Coverage statistics for `paper_embeddings` grouped by model/dims/quantization. */
export async function readEmbeddingStats(
  db: IngestDatabase,
  active?: EmbeddingKeyFilter,
) {
  const [totalRow, modelRows] = await Promise.all([
    db
      .prepare("SELECT count(*) AS n FROM papers WHERE deleted_at IS NULL")
      .first<{ n: number }>(),
    db
      .prepare(
        `SELECT e.model_id, e.dims, e.quant_type, count(*) AS n
         FROM paper_embeddings e
         JOIN papers p ON p.id = e.paper_id
         WHERE p.deleted_at IS NULL
         GROUP BY e.model_id, e.dims, e.quant_type
         ORDER BY n DESC, e.model_id ASC`,
      )
      .all<{
        model_id: string;
        dims: number;
        quant_type: QuantType;
        n: number;
      }>(),
  ]);
  const totalPapers = totalRow?.n ?? 0;
  const models = modelRows.results.map((r) => ({
    modelId: r.model_id,
    dims: Number(r.dims),
    quantType: r.quant_type,
    count: Number(r.n),
  }));
  const activeMatch = active
    ? models.find(
        (m) =>
          m.modelId === active.modelId &&
          m.dims === active.dims &&
          m.quantType === active.quantType,
      )
    : models[0];
  const embeddedCount = activeMatch?.count ?? 0;
  return {
    totalPapers,
    embeddedCount,
    coverageRatio: totalPapers > 0 ? embeddedCount / totalPapers : 0,
    models,
  };
}

/**
 * Resolve the target `(modelId, dims, quantType)` space for vector search.
 * When callers omit part of the tuple, pick the most populated compatible model
 * whose stored dimensions do not exceed `queryDims` (avoiding Matryoshka overflow).
 */
async function resolveSearchModel(
  db: IngestDatabase,
  queryDims: number,
  filter?: Partial<EmbeddingKeyFilter>,
): Promise<EmbeddingKeyFilter | null> {
  if (filter?.modelId && filter.dims !== undefined && filter.quantType) {
    return {
      modelId: filter.modelId,
      dims: filter.dims,
      quantType: filter.quantType,
    };
  }
  const clauses = [filter?.dims !== undefined ? "e.dims = ?" : "e.dims <= ?"];
  const params: (string | number)[] = [filter?.dims ?? queryDims];
  if (filter?.modelId) {
    clauses.push("e.model_id = ?");
    params.push(filter.modelId);
  }
  if (filter?.quantType) {
    clauses.push("e.quant_type = ?");
    params.push(filter.quantType);
  }
  const row = await db
    .prepare(
      `SELECT e.model_id, e.dims, e.quant_type, count(*) AS n
       FROM paper_embeddings e
       JOIN papers p ON p.id = e.paper_id
       WHERE p.deleted_at IS NULL AND ${clauses.join(" AND ")}
       GROUP BY e.model_id, e.dims, e.quant_type
       ORDER BY n DESC, e.model_id ASC
       LIMIT 1`,
    )
    .bind(...params)
    .first<{ model_id: string; dims: number; quant_type: QuantType }>();
  return row
    ? {
        modelId: row.model_id,
        dims: Number(row.dims),
        quantType: row.quant_type,
      }
    : null;
}

async function enrichSemanticHits(
  db: IngestDatabase,
  ranked: readonly { paperId: string; score: number }[],
): Promise<SemanticHit[]> {
  if (ranked.length === 0) return [];
  const ids = ranked.map((r) => r.paperId);
  const latest = (column: string) =>
    `(SELECT ${column} FROM feed_items WHERE paper_id=p.id ORDER BY day DESC, source LIMIT 1)`;
  const { results } = await db
    .prepare(
      `SELECT p.id, p.title, p.venue,
        (SELECT json_group_array(json(value)) FROM json_each(p.authors) WHERE cast(key AS integer) < 4) AS authors,
        json_array_length(p.authors) AS author_count,
        ${latest("day")} AS day,
        ${latest("source")} AS source,
        EXISTS(SELECT 1 FROM library_items l WHERE l.paper_id=p.id AND l.user_id='u_owner' AND l.deleted_at IS NULL) AS in_library
       FROM papers p
       WHERE p.deleted_at IS NULL AND p.id IN (${ids.map(() => "?").join(",")})`,
    )
    .bind(...ids)
    .all<Row>();

  const byId = new Map<string, Row>();
  for (const row of results) byId.set(String(row.id), row);

  const hits: SemanticHit[] = [];
  for (const entry of ranked) {
    const row = byId.get(entry.paperId);
    if (!row) continue;
    hits.push({
      paperId: entry.paperId,
      title: String(row.title),
      authors: JSON.parse(String(row.authors ?? "[]")) as { name: string }[],
      authorCount: Number(row.author_count ?? 0),
      day: (row.day ?? null) as string | null,
      source: (row.source ?? null) as string | null,
      venue: (row.venue ?? null) as string | null,
      score: Math.round(entry.score * 10_000) / 10_000,
      inLibrary: Boolean(row.in_library),
    });
  }
  return hits;
}

/**
 * Exact bounded similarity search over stored `paper_embeddings` rows.
 * Uses Hamming bit-popcount similarity for `binary` vectors and cosine
 * similarity for `float32`/`int8` vectors.
 */
export async function searchByEmbeddingVector(
  db: IngestDatabase,
  queryVector: ArrayLike<number>,
  options: Partial<EmbeddingKeyFilter> & {
    readonly limit?: number;
    readonly libraryOnly?: boolean;
    readonly kind?: string;
    readonly top?: boolean;
    readonly topVenues?: readonly string[];
    readonly excludePaperId?: string;
    readonly maxScan?: number;
  } = {},
): Promise<SemanticSearchResponse> {
  const limit = Math.max(1, Math.min(30, options.limit ?? 12));
  const maxScan = Math.max(limit, Math.min(20_000, options.maxScan ?? 5_000));
  const resolved = await resolveSearchModel(db, queryVector.length, options);
  if (!resolved) {
    return {
      items: [],
      modelId: options.modelId ?? null,
      dims: options.dims ?? null,
      quantType: options.quantType ?? null,
      scanned: 0,
    };
  }

  const normalizedQuery = truncateAndNormalize(queryVector, resolved.dims);
  const queryBinary =
    resolved.quantType === "binary"
      ? encodeVector(normalizedQuery, "binary")
      : null;

  const clauses = [
    "p.deleted_at IS NULL",
    "e.model_id = ?",
    "e.dims = ?",
    "e.quant_type = ?",
  ];
  const params: (string | number)[] = [
    resolved.modelId,
    resolved.dims,
    resolved.quantType,
  ];
  if (options.excludePaperId) {
    clauses.push("e.paper_id <> ?");
    params.push(options.excludePaperId);
  }
  if (options.libraryOnly) {
    clauses.push(
      "EXISTS(SELECT 1 FROM library_items l WHERE l.paper_id=p.id AND l.user_id='u_owner' AND l.deleted_at IS NULL)",
    );
  }
  if (options.kind) {
    clauses.push("coalesce(p.venue_kind, 'preprint') = ?");
    params.push(options.kind);
  }
  if (options.top) {
    clauses.push("p.venue IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(options.topVenues ?? []));
  }

  // Prioritize saved library papers ahead of unstarred feed history so personal
  // library items never age out of the bounded Worker CPU scan window (`maxScan`).
  const { results } = await db
    .prepare(
      `SELECT e.paper_id, e.vector
       FROM paper_embeddings e
       JOIN papers p ON p.id = e.paper_id
       WHERE ${clauses.join(" AND ")}
       ORDER BY
         EXISTS(SELECT 1 FROM library_items l WHERE l.paper_id=p.id AND l.user_id='u_owner' AND l.deleted_at IS NULL) DESC,
         p.created_at DESC,
         e.paper_id DESC
       LIMIT ?`,
    )
    .bind(...params, maxScan)
    .all<{ paper_id: string; vector: unknown }>();

  const scored: { paperId: string; score: number }[] = [];
  for (const row of results) {
    const rawBytes = toUint8Array(row.vector);
    const score = queryBinary
      ? hammingSimilarity(queryBinary, rawBytes, resolved.dims)
      : cosineSimilarity(
          normalizedQuery,
          decodeVector(rawBytes, resolved.dims, resolved.quantType),
        );
    scored.push({ paperId: row.paper_id, score });
  }

  scored.sort(
    (a, b) => b.score - a.score || a.paperId.localeCompare(b.paperId),
  );
  const topHits = await enrichSemanticHits(db, scored.slice(0, limit));
  return {
    items: topHits,
    modelId: resolved.modelId,
    dims: resolved.dims,
    quantType: resolved.quantType,
    scanned: results.length,
  };
}

/**
 * Pure document-to-document nearest-neighbor lookup using stored vectors.
 * Returns `null` when the seed paper does not exist in `papers`.
 */
export async function findSimilarPapers(
  db: IngestDatabase,
  paperId: string,
  options: Partial<EmbeddingKeyFilter> & {
    readonly limit?: number;
    readonly libraryOnly?: boolean;
    readonly maxScan?: number;
  } = {},
): Promise<SimilarPapersResponse | null> {
  const exists = await db
    .prepare("SELECT id FROM papers WHERE id = ? AND deleted_at IS NULL")
    .bind(paperId)
    .first<{ id: string }>();
  if (!exists) return null;

  const seed = await getPaperEmbedding(db, paperId, options);
  if (!seed) {
    return {
      seedPaperId: paperId,
      hasEmbedding: false,
      modelId: options.modelId ?? null,
      dims: options.dims ?? null,
      quantType: options.quantType ?? null,
      items: [],
    };
  }

  const search = await searchByEmbeddingVector(db, seed.vector, {
    modelId: seed.modelId,
    dims: seed.dims,
    quantType: seed.quantType,
    limit: options.limit ?? 10,
    libraryOnly: options.libraryOnly,
    excludePaperId: paperId,
    maxScan: options.maxScan,
  });

  return {
    seedPaperId: paperId,
    hasEmbedding: true,
    modelId: seed.modelId,
    dims: seed.dims,
    quantType: seed.quantType,
    items: search.items,
  };
}
