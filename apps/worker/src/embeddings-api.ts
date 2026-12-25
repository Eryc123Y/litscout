/**
 * Worker HTTP routes and config helpers for the opt-in scientific embedding layer.
 *
 * Exposes:
 * - `GET /api/v1/embeddings/status`: coverage & active model metadata
 * - `GET /api/v1/ingest/embeddings/missing`: paginated stale/missing paper list
 * - `POST /api/v1/ingest/embeddings`: idempotent batch upsert (budget-tracked)
 * - `GET /api/v1/search/semantic`: natural-language semantic search via configured provider
 * - `POST /api/v1/search/semantic`: vector semantic search (caller-encoded query vector)
 * - `GET /api/v1/papers/:id/similar`: pure document-to-document similarity over stored vectors
 */
import { Hono } from "hono";
import {
  workerEmbeddingConfigSchema,
  type WorkerEmbeddingConfig,
} from "@litscout/core/embedding-config";
import {
  embeddingsBatchInputSchema,
  embeddingsIngestPath,
  embeddingsMissingPath,
  embeddingsMissingQuerySchema,
  embeddingsStatusPath,
  semanticSearchPath,
  semanticSearchQuerySchema,
  semanticSearchVectorInputSchema,
  similarPapersQuerySchema,
} from "@litscout/pipeline/embedding-contracts";
import { createEmbeddingProvider } from "@litscout/pipeline/embeddings/provider";
import { paperIdSchema } from "@litscout/pipeline/library-contracts";
import {
  findSimilarPapers,
  listPapersNeedingEmbeddings,
  readEmbeddingStats,
  searchByEmbeddingVector,
  upsertPaperEmbeddings,
} from "@litscout/db/embeddings";
import type { WorkerBindings } from "./api-auth";
import { apiJson } from "./api-response";
import type { AppEnv } from "./env";
import { instanceInfo } from "./public-feed";

/** Parse `env.EMBEDDINGS_CONFIG` safely; fails closed to `null` when absent or invalid. */
export function parseWorkerEmbeddingConfig(
  env: AppEnv,
): WorkerEmbeddingConfig | null {
  if (!env.EMBEDDINGS_CONFIG) return null;
  try {
    const parsed = workerEmbeddingConfigSchema.safeParse(
      JSON.parse(env.EMBEDDINGS_CONFIG),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Construct the configured Worker embedding provider when explicitly enabled. */
export function workerEmbeddingProvider(env: AppEnv, fetchImpl?: typeof fetch) {
  const cfg = parseWorkerEmbeddingConfig(env);
  if (!cfg?.enabled) return null;
  return createEmbeddingProvider(cfg, {
    apiKey: env.EMBEDDINGS_API_KEY,
    fetchImpl,
  });
}

export const embeddingsApi = new Hono<WorkerBindings>();

for (const route of [
  embeddingsStatusPath,
  embeddingsIngestPath,
  embeddingsMissingPath,
  semanticSearchPath,
  "/papers/:id/similar",
]) {
  embeddingsApi.use(route, async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (!c.env.DB) {
      return apiJson(
        c,
        {
          success: false,
          error: { code: "UNAVAILABLE", message: "Database unavailable" },
        },
        503,
      );
    }
    await next();
  });
}

embeddingsApi.get(embeddingsStatusPath, async (c) => {
  const cfg = parseWorkerEmbeddingConfig(c.env);
  const stats = await readEmbeddingStats(
    c.env.DB!,
    cfg
      ? {
          modelId: cfg.model,
          dims: cfg.dimensions,
          quantType: cfg.quantization,
        }
      : undefined,
  );
  return apiJson(c, {
    success: true,
    data: {
      enabled: Boolean(cfg?.enabled),
      model: cfg?.model ?? null,
      dimensions: cfg?.dimensions ?? null,
      quantization: cfg?.quantization ?? null,
      ...stats,
    },
  });
});

embeddingsApi.get(embeddingsMissingPath, async (c) => {
  const query = embeddingsMissingQuerySchema.parse(c.req.query());
  const data = await listPapersNeedingEmbeddings(c.env.DB!, query);
  return apiJson(c, { success: true, data });
});

embeddingsApi.post(embeddingsIngestPath, async (c) => {
  const body = embeddingsBatchInputSchema.parse(c.get("ingestBody"));
  const result = await upsertPaperEmbeddings(c.env.DB!, body.embeddings);
  return apiJson(c, {
    success: true,
    data: {
      accepted: result.accepted,
      skipped: result.skipped,
      invalid: result.invalid,
    },
    meta: { rowsWritten: result.rowsWritten },
  });
});

embeddingsApi.get(semanticSearchPath, async (c) => {
  const parsed = semanticSearchQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    return apiJson(
      c,
      {
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message: parsed.error.issues.some((i) => i.path[0] === "q")
            ? "Semantic search needs at least three characters"
            : "Check the semantic search filters",
        },
      },
      400,
    );
  }
  const provider = workerEmbeddingProvider(c.env);
  if (!provider) {
    return apiJson(
      c,
      {
        success: false,
        error: {
          code: "EMBEDDINGS_DISABLED",
          message: "Semantic search is disabled on this instance",
        },
      },
      503,
    );
  }
  const { q, limit, kind, top, libraryOnly, modelId, dims, quantType } =
    parsed.data;
  try {
    const [queryVec] = await provider.embedQueries([q]);
    const data = await searchByEmbeddingVector(c.env.DB!, queryVec!, {
      modelId: modelId ?? provider.model,
      dims: dims ?? provider.dimensions,
      quantType: quantType ?? provider.quantization,
      limit,
      kind,
      top,
      topVenues: instanceInfo(c.env).topVenues,
      libraryOnly,
    });
    return apiJson(c, { success: true, data });
  } catch {
    return apiJson(c, {
      success: true,
      data: {
        items: [],
        modelId: modelId ?? provider.model,
        dims: dims ?? provider.dimensions,
        quantType: quantType ?? provider.quantization,
        scanned: 0,
        degraded: true,
        message: "Embedding provider unavailable; use keyword search instead",
      },
    });
  }
});

embeddingsApi.post(semanticSearchPath, async (c) => {
  const body = semanticSearchVectorInputSchema.parse(await c.req.json());
  const cfg = parseWorkerEmbeddingConfig(c.env);
  const data = await searchByEmbeddingVector(c.env.DB!, body.vector, {
    modelId: body.modelId ?? cfg?.model,
    dims: body.dims ?? cfg?.dimensions,
    quantType: body.quantType ?? cfg?.quantization,
    limit: body.limit,
    kind: body.kind,
    top: body.top,
    topVenues: instanceInfo(c.env).topVenues,
    libraryOnly: body.libraryOnly,
  });
  return apiJson(c, { success: true, data });
});

embeddingsApi.get("/papers/:id/similar", async (c) => {
  const paperId = paperIdSchema.parse(c.req.param("id"));
  const query = similarPapersQuerySchema.parse(c.req.query());
  const cfg = parseWorkerEmbeddingConfig(c.env);
  const data = await findSimilarPapers(c.env.DB!, paperId, {
    limit: query.limit,
    libraryOnly: query.libraryOnly,
    modelId: query.modelId ?? cfg?.model,
    dims: query.dims ?? cfg?.dimensions,
    quantType: query.quantType ?? cfg?.quantization,
  });
  if (!data) {
    return apiJson(
      c,
      {
        success: false,
        error: { code: "NOT_FOUND", message: "Paper not found" },
      },
      404,
    );
  }
  return apiJson(c, { success: true, data });
});
