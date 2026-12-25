/**
 * OpenAI-compatible HTTP `/v1/embeddings` client and deterministic offline mock
 * provider for testing and zero-network evaluation.
 *
 * Never logs or exposes bearer credentials in error messages. Retries transient
 * 429/5xx/network failures with bounded backoff and degrades cleanly via typed
 * `EmbeddingProviderError`.
 */
import { z } from "zod";
import {
  defaultQueryInstruction,
  type EmbeddingConfig,
  type WorkerEmbeddingConfig,
} from "@litscout/core/embedding-config";
import type { EmbeddingProvider, QuantType } from "./types";
import { truncateAndNormalize } from "./vectors";

/** Typed failure surfaced by embedding providers without leaking secrets. */
export class EmbeddingProviderError extends Error {
  readonly status?: number;
  readonly retryable: boolean;

  constructor(
    message: string,
    options: { status?: number; retryable: boolean; cause?: unknown },
  ) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = "EmbeddingProviderError";
    this.status = options.status;
    this.retryable = options.retryable;
  }
}

const openAiEmbeddingsResponseSchema = z.object({
  data: z.array(
    z.object({
      index: z.number().int().nonnegative(),
      embedding: z.array(z.number().finite()).min(1),
    }),
  ),
});

export interface OpenAIProviderOptions {
  readonly baseUrl: string;
  readonly model: string;
  readonly dimensions: number;
  readonly quantization?: QuantType;
  readonly queryInstruction?: string;
  readonly batchSize?: number;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Resolve the full `/embeddings` URL from an OpenAI-compatible base URL. */
export function resolveEmbeddingsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return trimmed.endsWith("/embeddings") ? trimmed : `${trimmed}/embeddings`;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelayMs(
  response: Response | null,
  attempt: number,
  timeoutMs: number,
): number {
  const header = response?.headers.get("retry-after");
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(timeoutMs, Math.round(seconds * 1000));
    }
  }
  return Math.min(timeoutMs, 250 * 2 ** attempt);
}

/**
 * Pluggable OpenAI-compatible `/v1/embeddings` provider supporting SPECTER3
 * sidecars (FastAPI/TEI/vLLM) and remote OpenAI-compatible embedding APIs.
 */
export class OpenAICompatibleEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  readonly dimensions: number;
  readonly quantization: QuantType;
  readonly queryInstruction: string;
  private readonly endpoint: string;
  private readonly batchSize: number;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly apiKey?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: OpenAIProviderOptions) {
    this.endpoint = resolveEmbeddingsUrl(options.baseUrl);
    this.model = options.model;
    this.dimensions = options.dimensions;
    this.quantization = options.quantization ?? "float32";
    this.queryInstruction = options.queryInstruction ?? defaultQueryInstruction;
    this.batchSize = Math.max(1, options.batchSize ?? 32);
    this.timeoutMs = Math.max(1000, options.timeoutMs ?? 15_000);
    this.maxRetries = Math.max(0, options.maxRetries ?? 2);
    this.apiKey = options.apiKey?.trim() || undefined;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.sleep = options.sleep ?? defaultSleep;
  }

  async embedDocuments(texts: readonly string[]): Promise<Float32Array[]> {
    return this.embedBatched(texts);
  }

  async embedQueries(queries: readonly string[]): Promise<Float32Array[]> {
    const prefixed = queries.map((q) =>
      this.queryInstruction ? `${this.queryInstruction}${q}` : q,
    );
    return this.embedBatched(prefixed);
  }

  async healthCheck(): Promise<{
    ok: boolean;
    latencyMs: number;
    error?: string;
  }> {
    const started = Date.now();
    try {
      const vectors = await this.embedSingleBatch(["health check"]);
      return {
        ok: vectors.length === 1 && vectors[0]!.length === this.dimensions,
        latencyMs: Date.now() - started,
      };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error:
          error instanceof Error ? error.message : "Embedding probe failed",
      };
    }
  }

  private async embedBatched(
    inputs: readonly string[],
  ): Promise<Float32Array[]> {
    if (inputs.length === 0) return [];
    const results: Float32Array[] = [];
    for (let i = 0; i < inputs.length; i += this.batchSize) {
      const slice = inputs.slice(i, i + this.batchSize);
      const batchVectors = await this.embedSingleBatch(slice);
      results.push(...batchVectors);
    }
    return results;
  }

  private async embedSingleBatch(
    inputs: readonly string[],
  ): Promise<Float32Array[]> {
    const payload = JSON.stringify({
      model: this.model,
      input: inputs,
      dimensions: this.dimensions,
      encoding_format: "float",
    });
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
    };

    let lastError: EmbeddingProviderError | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let response: Response | null = null;
      try {
        response = await this.fetchImpl(this.endpoint, {
          method: "POST",
          redirect: "error",
          headers,
          body: payload,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (error) {
        const timedOut =
          error instanceof Error &&
          (error.name === "TimeoutError" || error.name === "AbortError");
        lastError = new EmbeddingProviderError(
          timedOut
            ? `Embedding provider timed out after ${this.timeoutMs}ms`
            : "Embedding provider request failed",
          { retryable: true, cause: error },
        );
        if (attempt < this.maxRetries) {
          await this.sleep(retryDelayMs(null, attempt, this.timeoutMs));
          continue;
        }
        throw lastError;
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        const retryable = response.status === 429 || response.status >= 500;
        lastError = new EmbeddingProviderError(
          `Embedding provider returned HTTP ${response.status}`,
          { status: response.status, retryable },
        );
        if (retryable && attempt < this.maxRetries) {
          await this.sleep(retryDelayMs(response, attempt, this.timeoutMs));
          continue;
        }
        throw lastError;
      }

      const raw = await response.json().catch(() => null);
      return this.parseBatchResponse(raw, inputs.length);
    }
    throw (
      lastError ??
      new EmbeddingProviderError("Embedding request failed", {
        retryable: false,
      })
    );
  }

  private parseBatchResponse(
    raw: unknown,
    expectedCount: number,
  ): Float32Array[] {
    const parsed = openAiEmbeddingsResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new EmbeddingProviderError(
        "Embedding provider returned an invalid payload",
        { retryable: false },
      );
    }
    if (parsed.data.data.length !== expectedCount) {
      throw new EmbeddingProviderError(
        `Embedding provider returned ${parsed.data.data.length} vectors for ${expectedCount} inputs`,
        { retryable: false },
      );
    }
    const ordered = new Array<Float32Array | undefined>(expectedCount);
    for (const item of parsed.data.data) {
      if (item.index >= expectedCount || ordered[item.index] !== undefined) {
        throw new EmbeddingProviderError(
          "Embedding provider returned duplicate or out-of-range vector indices",
          { retryable: false },
        );
      }
      // Supports both servers honoring `dimensions` and full-dim servers via Matryoshka truncation.
      ordered[item.index] = truncateAndNormalize(
        item.embedding,
        this.dimensions,
      );
    }
    return ordered as Float32Array[];
  }
}

/** Build an `OpenAICompatibleEmbeddingProvider` from validated config when enabled. */
export function createEmbeddingProvider(
  config: EmbeddingConfig | WorkerEmbeddingConfig,
  options: {
    apiKey?: string;
    env?: Readonly<Record<string, string | undefined>>;
    fetchImpl?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): OpenAICompatibleEmbeddingProvider | null {
  if (!config.enabled || !config.baseUrl) return null;
  const apiKeyEnv = "apiKeyEnv" in config ? config.apiKeyEnv : undefined;
  const apiKey =
    options.apiKey ?? (apiKeyEnv ? options.env?.[apiKeyEnv] : undefined);
  return new OpenAICompatibleEmbeddingProvider({
    baseUrl: config.baseUrl,
    model: config.model,
    dimensions: config.dimensions,
    quantization: config.quantization,
    queryInstruction: config.queryInstruction,
    batchSize: "batchSize" in config ? config.batchSize : 32,
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
    apiKey,
    fetchImpl: options.fetchImpl,
    sleep: options.sleep,
  });
}

function fnv1a32(input: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Deterministic pure-TS embedding provider using signed feature hashing over
 * word tokens and character trigrams. Zero network calls; intended for unit,
 * integration, and offline evaluation tests.
 */
export class DeterministicMockEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  readonly dimensions: number;
  readonly quantization: QuantType;
  readonly queryInstruction: string;

  constructor(
    options: {
      model?: string;
      dimensions?: number;
      quantization?: QuantType;
      queryInstruction?: string;
    } = {},
  ) {
    this.model = options.model ?? "mock/specter3-test";
    this.dimensions = options.dimensions ?? 64;
    this.quantization = options.quantization ?? "float32";
    this.queryInstruction = options.queryInstruction ?? defaultQueryInstruction;
  }

  async embedDocuments(texts: readonly string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.project(text));
  }

  async embedQueries(queries: readonly string[]): Promise<Float32Array[]> {
    // Strip the instruction prefix during local lexical hashing so queries
    // remain directly comparable to unprefixed document vectors.
    return queries.map((query) => this.project(query));
  }

  async healthCheck() {
    return { ok: true, latencyMs: 0 };
  }

  private project(text: string): Float32Array {
    const vec = new Float32Array(this.dimensions);
    const cleaned = text.toLowerCase().replace(/[^a-z0-9\s]+/g, " ");
    const tokens = cleaned.split(/\s+/).filter((t) => t.length >= 2);
    if (tokens.length === 0) {
      vec[0] = 1;
      return vec;
    }
    for (const token of tokens) {
      const idx = fnv1a32(`tok:${token}`) % this.dimensions;
      const sign = (fnv1a32(`sgn:${token}`, 0x9e3779b1) & 1) === 0 ? 1 : -1;
      vec[idx] = vec[idx]! + sign * 2.0;
      // Add character trigrams so morphological variants share partial similarity.
      if (token.length >= 4) {
        for (let i = 0; i <= token.length - 3; i++) {
          const tri = token.slice(i, i + 3);
          const tIdx = fnv1a32(`tri:${tri}`) % this.dimensions;
          const tSign = (fnv1a32(`tsg:${tri}`, 0x85ebca6b) & 1) === 0 ? 1 : -1;
          vec[tIdx] = vec[tIdx]! + tSign * 0.5;
        }
      }
    }
    return truncateAndNormalize(vec, this.dimensions);
  }
}
