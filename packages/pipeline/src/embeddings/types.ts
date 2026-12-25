/**
 * Core interfaces and shared types for the pluggable scientific embedding layer.
 *
 * Follows SPECTER3 asymmetric encoding conventions: paper documents are encoded
 * without a prompt prefix, while natural-language search queries prepend a task
 * instruction prefix.
 */
import type { EmbeddingQuantization } from "@litscout/core/embedding-config";

export type QuantType = EmbeddingQuantization;

/** Minimal paper text payload used for embedding generation and hash checks. */
export interface PaperEmbeddingInput {
  readonly paperId: string;
  readonly title: string;
  readonly abstract?: string | null;
}

/** Stored embedding row decoded from SQLite/D1. */
export interface StoredPaperEmbedding {
  readonly paperId: string;
  readonly modelId: string;
  readonly dims: number;
  readonly quantType: QuantType;
  readonly vector: Uint8Array;
  readonly textHash: string;
  readonly createdAt: string;
}

/**
 * Pluggable embedding inference provider (OpenAI-compatible `/v1/embeddings`
 * server, self-hosted SPECTER3 sidecar, or deterministic local mock).
 */
export interface EmbeddingProvider {
  readonly model: string;
  readonly dimensions: number;
  readonly quantization: QuantType;
  readonly queryInstruction: string;
  /** Encode paper documents (`title + "\n" + abstract`) with NO instruction prefix. */
  embedDocuments(texts: readonly string[]): Promise<Float32Array[]>;
  /** Encode natural-language search queries with the configured `queryInstruction` prefix. */
  embedQueries(queries: readonly string[]): Promise<Float32Array[]>;
  /** Optional connectivity probe for `litscout embeddings status` and `doctor`. */
  healthCheck?(): Promise<{ ok: boolean; latencyMs: number; error?: string }>;
}
