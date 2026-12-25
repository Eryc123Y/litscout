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
  isLoopbackEmbeddingUrl,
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

/**
 * Whether this Worker runtime can reach the configured `/v1/embeddings` URL
 * for live query encoding. Loopback endpoints are reachable only on an own
 * server (`LITSCOUT_RUNTIME=server`) or local dev, never from Cloudflare edge.
 */
export function isWorkerEmbeddingProviderReachable(
  env: AppEnv,
  cfg: WorkerEmbeddingConfig | null,
): boolean {
  if (!cfg?.enabled || !cfg.baseUrl) return false;
  if (!isLoopbackEmbeddingUrl(cfg.baseUrl)) return true;
  return env.LITSCOUT_RUNTIME === "server" || env.LOCAL_DEV === "true";
}

/** Construct the configured Worker embedding provider when reachable on this runtime. */
export function workerEmbeddingProvider(env: AppEnv, fetchImpl?: typeof fetch) {
  const cfg = parseWorkerEmbeddingConfig(env);
  if (!cfg || !isWorkerEmbeddingProviderReachable(env, cfg)) return null;
  return createEmbeddingProvider(cfg, {
    apiKey: env.EMBEDDINGS_API_KEY,
    fetchImpl,
  });
}

/**
 * Resolve model filter overrides without mixing Worker default dimensions or
 * quantization into a caller's explicit override.
 */
function resolveSearchFilter(
  cfg: WorkerEmbeddingConfig | null,
  overrides: {
    modelId?: string;
    dims?: number;
    quantType?: WorkerEmbeddingConfig["quantization"];
  },
  vectorLength?: number,
) {
  const hasOverride =
    overrides.modelId !== undefined ||
    overrides.dims !== undefined ||
    overrides.quantType !== undefined;
  if (hasOverride) return overrides;
  if (
    cfg?.enabled &&
    (vectorLength === undefined || vectorLength >= cfg.dimensions)
  ) {
    return {
      modelId: cfg.model,
      dims: cfg.dimensions,
      quantType: cfg.quantization,
    };
  }
  return {};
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
      querySearchEnabled: isWorkerEmbeddingProviderReachable(c.env, cfg),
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
  if (
    (modelId !== undefined && modelId !== provider.model) ||
    (dims !== undefined && dims > provider.dimensions)
  ) {
    return apiJson(
      c,
      {
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message:
            "Query modelId/dims overrides must match the active embedding provider",
        },
      },
      400,
    );
  }
  const targetDims = dims ?? provider.dimensions;
  const targetQuant = quantType ?? provider.quantization;
  let queryVec: Float32Array;
  try {
    const [encoded] = await provider.embedQueries([q]);
    queryVec = encoded!;
  } catch {
    return apiJson(c, {
      success: true,
      data: {
        items: [],
        modelId: provider.model,
        dims: targetDims,
        quantType: targetQuant,
        scanned: 0,
        degraded: true,
        message: "Embedding provider unavailable; use keyword search instead",
      },
    });
  }
  const data = await searchByEmbeddingVector(c.env.DB!, queryVec, {
    modelId: provider.model,
    dims: targetDims,
    quantType: targetQuant,
    limit,
    kind,
    top,
    topVenues: instanceInfo(c.env).topVenues,
    libraryOnly,
  });
  return apiJson(c, { success: true, data });
});

embeddingsApi.post(semanticSearchPath, async (c) => {
  const body = semanticSearchVectorInputSchema.parse(await c.req.json());
  const cfg = parseWorkerEmbeddingConfig(c.env);
  const filter = resolveSearchFilter(
    cfg,
    { modelId: body.modelId, dims: body.dims, quantType: body.quantType },
    body.vector.length,
  );
  const data = await searchByEmbeddingVector(c.env.DB!, body.vector, {
    ...filter,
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
  const filter = resolveSearchFilter(cfg, {
    modelId: query.modelId,
    dims: query.dims,
    quantType: query.quantType,
  });
  const data = await findSimilarPapers(c.env.DB!, paperId, {
    limit: query.limit,
    libraryOnly: query.libraryOnly,
    ...filter,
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
