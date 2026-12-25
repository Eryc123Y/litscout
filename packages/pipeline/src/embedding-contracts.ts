/**
 * Shared Zod contracts and route constants for the scientific embedding layer.
 *
 * Used across DB storage, Worker HTTP API, MCP tools, CLI commands, and Web UI
 * so all boundaries share identical validation limits and payload shapes.
 */
import { z } from "zod";
import {
  embeddingModelSchema,
  embeddingQuantizationSchema,
} from "@litscout/core/embedding-config";
import { daySchema } from "./contracts/index";
import { paperIdSchema } from "./library-contracts";
import { booleanQuery, venueKindQuery } from "./query-filters";

export const embeddingsIngestPath = "/ingest/embeddings";
export const embeddingsMissingPath = "/ingest/embeddings/missing";
export const embeddingsStatusPath = "/embeddings/status";
export const semanticSearchPath = "/search/semantic";
export const embeddingsBatchMax = 64;

/** Single paper embedding record for batch upload over HTTP JSON. */
export const embeddingUploadItemSchema = z.strictObject({
  paperId: paperIdSchema,
  modelId: embeddingModelSchema,
  dims: z.number().int().min(16).max(4096),
  quantType: embeddingQuantizationSchema,
  /** Base64-encoded compact vector bytes (float32 LE, int8 with scale, or binary). */
  vectorBase64: z.string().min(4).max(32_768),
  /** SHA-256 hex digest of normalized `title + "\n" + abstract`. */
  textHash: z.string().regex(/^[a-f0-9]{64}$/),
});

export const embeddingsBatchInputSchema = z.strictObject({
  embeddings: z.array(embeddingUploadItemSchema).min(1).max(embeddingsBatchMax),
});

export const embeddingsMissingQuerySchema = z.object({
  modelId: embeddingModelSchema,
  dims: z.coerce.number().int().min(16).max(4096),
  quantType: embeddingQuantizationSchema.default("float32"),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  day: daySchema.optional(),
  after: paperIdSchema.optional(),
  libraryOnly: booleanQuery,
});

export const missingEmbeddingItemSchema = z.object({
  paperId: paperIdSchema,
  title: z.string(),
  abstract: z.string().nullable(),
  storedTextHash: z.string().nullable(),
});

export const embeddingsMissingResponseSchema = z.object({
  items: z.array(missingEmbeddingItemSchema).max(100),
  nextCursor: paperIdSchema.nullable(),
});

export const embeddingsStatusSchema = z.object({
  enabled: z.boolean(),
  /** True when this Worker runtime can reach the configured embedding endpoint for live queries. */
  querySearchEnabled: z.boolean().optional(),
  model: z.string().nullable(),
  dimensions: z.number().int().nullable(),
  quantization: embeddingQuantizationSchema.nullable(),
  totalPapers: z.number().int().nonnegative(),
  embeddedCount: z.number().int().nonnegative(),
  coverageRatio: z.number().min(0).max(1),
  models: z.array(
    z.object({
      modelId: z.string(),
      dims: z.number().int(),
      quantType: embeddingQuantizationSchema,
      count: z.number().int().nonnegative(),
    }),
  ),
});

export const semanticSearchQuerySchema = z.object({
  q: z.string().trim().min(3).max(500),
  limit: z.coerce.number().int().min(1).max(30).default(12),
  kind: venueKindQuery.optional(),
  top: booleanQuery,
  libraryOnly: booleanQuery,
  modelId: embeddingModelSchema.optional(),
  dims: z.coerce.number().int().min(16).max(4096).optional(),
  quantType: embeddingQuantizationSchema.optional(),
});

/** POST body for semantic search with a caller-encoded query vector. */
export const semanticSearchVectorInputSchema = z
  .strictObject({
    vector: z.array(z.number().finite()).min(16).max(4096),
    limit: z.number().int().min(1).max(30).default(12),
    kind: venueKindQuery.optional(),
    top: z.boolean().optional(),
    libraryOnly: z.boolean().optional(),
    modelId: embeddingModelSchema.optional(),
    dims: z.number().int().min(16).max(4096).optional(),
    quantType: embeddingQuantizationSchema.optional(),
  })
  .refine((v) => v.dims === undefined || v.dims <= v.vector.length, {
    path: ["dims"],
    message: "dims cannot exceed vector length",
  });

export const similarPapersQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(30).default(10),
  libraryOnly: booleanQuery,
  modelId: embeddingModelSchema.optional(),
  dims: z.coerce.number().int().min(16).max(4096).optional(),
  quantType: embeddingQuantizationSchema.optional(),
});

export const semanticHitSchema = z.object({
  paperId: z.string(),
  title: z.string(),
  authors: z.array(z.object({ name: z.string() })).max(4),
  authorCount: z.number().int().nonnegative(),
  day: daySchema.nullable(),
  source: z.string().nullable(),
  venue: z.string().nullable(),
  score: z.number(),
  inLibrary: z.boolean(),
});

export const semanticSearchResponseSchema = z.object({
  items: z.array(semanticHitSchema).max(30),
  modelId: z.string().nullable(),
  dims: z.number().int().nullable(),
  quantType: embeddingQuantizationSchema.nullable(),
  scanned: z.number().int().nonnegative(),
  degraded: z.boolean().optional(),
  message: z.string().optional(),
});

export const similarPapersResponseSchema = z.object({
  seedPaperId: z.string(),
  hasEmbedding: z.boolean(),
  modelId: z.string().nullable(),
  dims: z.number().int().nullable(),
  quantType: embeddingQuantizationSchema.nullable(),
  items: z.array(semanticHitSchema).max(30),
});

export const semanticMcpSchemas = {
  semantic_search: z.object({
    q: z.string().trim().min(3).max(500),
    limit: z.number().int().min(1).max(30).default(10),
    libraryOnly: z.boolean().optional(),
    kind: venueKindQuery.optional(),
    top: z.boolean().optional(),
  }),
  find_similar_papers: z.object({
    paperId: paperIdSchema,
    limit: z.number().int().min(1).max(30).default(10),
    libraryOnly: z.boolean().optional(),
  }),
};

export type EmbeddingUploadItem = z.output<typeof embeddingUploadItemSchema>;
export type SemanticHit = z.output<typeof semanticHitSchema>;
export type SemanticSearchResponse = z.output<
  typeof semanticSearchResponseSchema
>;
export type SimilarPapersResponse = z.output<
  typeof similarPapersResponseSchema
>;
export type EmbeddingsStatus = z.output<typeof embeddingsStatusSchema>;
