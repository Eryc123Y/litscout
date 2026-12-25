/**
 * Configuration schema for the optional scientific embedding layer.
 *
 * Strictly opt-in (`enabled: false` by default) so keyword-only and existing
 * LLM triage setups remain unchanged. Rejects plaintext HTTP endpoints outside
 * loopback interfaces and forbids embedding raw API secrets in config files.
 */
import { z } from "zod";

export const embeddingQuantizationSchema = z.enum([
  "float32",
  "int8",
  "binary",
]);
export type EmbeddingQuantization = z.output<
  typeof embeddingQuantizationSchema
>;

export const defaultQueryInstruction =
  "Instruct: Given a scientific research query, retrieve relevant research papers\nQuery: ";

const isLoopbackHostname = (hostname: string) =>
  hostname === "localhost" ||
  hostname === "[::1]" ||
  (hostname.startsWith("127.") && z.ipv4().safeParse(hostname).success);

const dnsHostname =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const canonicalHost = (host: string) => host.toLowerCase().replace(/\.$/, "");
const isPublicHostname = (host: string) =>
  dnsHostname.test(host) &&
  !/\.[0-9]+$|\.(?:localhost|local|internal|lan|home\.arpa|onion)$/.test(host);

/** True when a valid URL points at the local loopback interface. */
export function isLoopbackEmbeddingUrl(value: string | undefined): boolean {
  if (!value || !URL.canParse(value)) return false;
  return isLoopbackHostname(new URL(value).hostname);
}

/**
 * OpenAI-compatible embedding base URL:
 * - `http:` is permitted strictly on loopback (`localhost`, `127.x.x.x`, `[::1]`).
 * - `https:` is permitted on loopback or public DNS hostnames (rejecting raw IPs,
 *   link-local metadata addresses, `0.0.0.0`, and `.local`/`.internal`/`.lan` suffixes).
 */
export const embeddingBaseUrlSchema = z
  .url({ protocol: /^https?$/ })
  .max(512)
  .refine((value) => {
    if (/[?#]/.test(value) || !URL.canParse(value)) return false;
    const url = new URL(value);
    if (url.username || url.password) return false;
    if (url.protocol === "http:") return isLoopbackHostname(url.hostname);
    return (
      isLoopbackHostname(url.hostname) ||
      isPublicHostname(canonicalHost(url.hostname))
    );
  }, "Expected a public HTTPS hostname or an HTTP(S) loopback URL without credentials, query or fragment");

const blockedEnvPrefix = /^(?:CLOUDFLARE|CF|AWS|GITHUB|GH|GOOGLE|AZURE|NPM)_/i;

/** Environment variable name holding an optional bearer token for the embedding server. */
export const embeddingApiKeyEnvSchema = z
  .string()
  .min(1)
  .max(96)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Use an environment variable name")
  .refine(
    (name) =>
      /_(?:API_KEY|KEY|TOKEN)$/.test(name) && !blockedEnvPrefix.test(name),
    "Use an environment variable ending in _API_KEY, _KEY or _TOKEN",
  );

export const embeddingModelSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[\w][\w./:-]*$/, "Invalid embedding model identifier");

export const semanticRecallConfigSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    topK: z.number().int().min(1).max(200).default(25),
    minScore: z.number().min(-1).max(1).default(0.35),
    maxCandidates: z.number().int().min(1).max(500).default(100),
  })
  .prefault({});

export const tasteRankingConfigSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    /** Minimum verified human-labeled items before switching from prototypes to linear model. */
    linearMinLabeled: z.number().int().min(10).max(1000).default(80),
    /** Exponential decay half-life in days for training weights. */
    halfLifeDays: z.number().min(1).max(365).default(30),
    /** L2 regularization strength for the linear taste ranker. */
    l2Lambda: z.number().min(0.0001).max(100).default(1.0),
  })
  .prefault({});

/** Complete opt-in configuration block for scientific embeddings (Issue #16). */
export const embeddingConfigSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    baseUrl: embeddingBaseUrlSchema.optional(),
    apiKeyEnv: embeddingApiKeyEnvSchema.optional(),
    model: embeddingModelSchema.default("allenai/specter3-small"),
    dimensions: z.number().int().min(16).max(4096).default(256),
    quantization: embeddingQuantizationSchema.default("float32"),
    queryInstruction: z.string().max(512).default(defaultQueryInstruction),
    batchSize: z.number().int().min(1).max(256).default(32),
    timeoutMs: z.number().int().min(1000).max(120_000).default(15_000),
    maxRetries: z.number().int().min(0).max(5).default(2),
    semanticRecall: semanticRecallConfigSchema,
    tasteRanking: tasteRankingConfigSchema,
  })
  .superRefine((cfg, ctx) => {
    if (cfg.enabled && !cfg.baseUrl) {
      ctx.addIssue({
        code: "custom",
        path: ["baseUrl"],
        message:
          "embeddings.baseUrl is required when embeddings.enabled is true",
      });
    }
    if (cfg.quantization === "binary" && cfg.dimensions % 8 !== 0) {
      ctx.addIssue({
        code: "custom",
        path: ["dimensions"],
        message:
          "embeddings.dimensions must be a multiple of 8 when quantization is binary",
      });
    }
  })
  .prefault({});

export type EmbeddingConfig = z.output<typeof embeddingConfigSchema>;

/** Non-secret subset of EmbeddingConfig safe to expose as Worker plain vars. */
export const workerEmbeddingConfigSchema = z.strictObject({
  enabled: z.boolean(),
  baseUrl: embeddingBaseUrlSchema.optional(),
  model: embeddingModelSchema,
  dimensions: z.number().int().min(16).max(4096),
  quantization: embeddingQuantizationSchema,
  queryInstruction: z.string().max(512),
  timeoutMs: z.number().int().min(1000).max(120_000),
  maxRetries: z.number().int().min(0).max(5),
});
export type WorkerEmbeddingConfig = z.output<
  typeof workerEmbeddingConfigSchema
>;

/** Serialize non-secret embedding runtime fields for Worker deployment vars. */
export function toWorkerEmbeddingConfig(
  cfg: EmbeddingConfig,
): WorkerEmbeddingConfig {
  return {
    enabled: cfg.enabled,
    ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
    model: cfg.model,
    dimensions: cfg.dimensions,
    quantization: cfg.quantization,
    queryInstruction: cfg.queryInstruction,
    timeoutMs: cfg.timeoutMs,
    maxRetries: cfg.maxRetries,
  };
}
