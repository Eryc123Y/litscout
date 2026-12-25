/**
 * CLI commands and runtime helpers for the opt-in scientific embedding layer.
 *
 * Implements:
 * - `litscout embeddings status`
 * - `litscout embeddings backfill [--day DAY] [--limit N] [--library-only] [--dry-run]`
 * - `litscout similar <paper_id> [--limit N] [--library-only]`
 * - Semantic query helper for `litscout search --semantic <query>`
 * - Opt-in Stage-2 semantic taste pre-ranking signal computation for `digest`
 */
import { z } from "zod";
import type { LitScoutConfig } from "@litscout/core";
import { daySchema, type FeedItem } from "@litscout/pipeline/contracts/index";
import type { FeedApi } from "@litscout/pipeline/api";
import {
  embeddingsBatchMax,
  embeddingsIngestPath,
  embeddingsMissingPath,
  embeddingsMissingResponseSchema,
  embeddingsStatusPath,
  embeddingsStatusSchema,
  semanticSearchPath,
  semanticSearchResponseSchema,
  similarPapersResponseSchema,
} from "@litscout/pipeline/embedding-contracts";
import {
  base64Encode,
  createEmbeddingProvider,
  encodeVector,
  normalizePaperText,
  paperTextHash,
  rankSemanticTaste,
} from "@litscout/pipeline/embeddings/index";
import { paperIdSchema } from "@litscout/pipeline/library-contracts";
import {
  evalDayRecordSchema,
  type EvalDayRecord,
  type EvalLabel,
} from "@litscout/pipeline/eval/dataset";
import { loadFullFeed } from "@litscout/pipeline/read-client";
import { shiftDay } from "@litscout/pipeline/daily";
import { writeReservation } from "@litscout/pipeline/write-reservation";
import {
  UsageError,
  type CommandResult,
  type SetupDeps,
} from "./command-types";
import { endpointConfig } from "./endpoint";
import { flowOptions } from "./flow-options";
import { credential, flowApi, type FlowDeps } from "./flow-runtime";

export type EmbeddingsCliOptions =
  | { action: "status" }
  | {
      action: "backfill";
      day?: string;
      limit: number;
      libraryOnly: boolean;
      dryRun: boolean;
    };

export type SimilarCliOptions = {
  paperId: string;
  limit: number;
  libraryOnly: boolean;
};

/** Parse options for `litscout embeddings status|backfill`. */
export function embeddingsOptions(
  args: readonly string[],
): EmbeddingsCliOptions {
  const [action, ...rest] = args;
  if (action === "status") {
    if (rest.length) throw new UsageError("Use embeddings status [--json]");
    return { action: "status" };
  }
  if (action === "backfill") {
    let opts: ReturnType<typeof flowOptions>;
    try {
      opts = flowOptions(rest, ["day", "limit", "library-only", "dry-run"]);
    } catch (error) {
      throw new UsageError((error as Error).message);
    }
    if (opts.positional.length) {
      throw new UsageError(
        "Use embeddings backfill [--day YYYY-MM-DD] [--limit N] [--library-only] [--dry-run]",
      );
    }
    const day = opts.values.day ? daySchema.parse(opts.values.day) : undefined;
    const limit = z.coerce
      .number()
      .int()
      .min(1)
      .max(5000)
      .default(500)
      .parse(opts.values.limit ?? "500");
    return {
      action: "backfill",
      day,
      limit,
      libraryOnly: opts.values["library-only"] === "true",
      dryRun: opts.values["dry-run"] === "true",
    };
  }
  throw new UsageError(
    "Use embeddings status | embeddings backfill [--day YYYY-MM-DD] [--limit N] [--library-only] [--dry-run]",
  );
}

/** Parse options for `litscout similar <paper_id> [--limit N] [--library-only]`. */
export function similarOptions(args: readonly string[]): SimilarCliOptions {
  let opts: ReturnType<typeof flowOptions>;
  try {
    opts = flowOptions(args, ["limit", "library-only"]);
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  if (opts.positional.length !== 1) {
    throw new UsageError("Use similar <paper_id> [--limit N] [--library-only]");
  }
  const paperId = paperIdSchema.parse(opts.positional[0]);
  const limit = z.coerce
    .number()
    .int()
    .min(1)
    .max(30)
    .default(10)
    .parse(opts.values.limit ?? "10");
  return {
    paperId,
    limit,
    libraryOnly: opts.values["library-only"] === "true",
  };
}

/** Construct the CLI embedding provider from validated config when enabled. */
export function cliEmbeddingProvider(deps: FlowDeps, config: LitScoutConfig) {
  return createEmbeddingProvider(config.embeddings, {
    env: deps.env ?? process.env,
    fetchImpl: deps.fetch,
    sleep: deps.flow?.sleep ? (ms) => deps.flow!.sleep!(ms) : undefined,
  });
}

async function apiRequester(deps: SetupDeps, config: LitScoutConfig) {
  const base = (await endpointConfig(config, deps.dir)).config.instance
    .publicUrl;
  if (!base) {
    throw new UsageError("Set instance.publicUrl before using embeddings");
  }
  const token = await credential(deps, base);
  return async (route: string, body?: unknown) => {
    const response = await deps.fetch(new URL("/api/v1" + route, base), {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new UsageError(
        response.status === 404
          ? "Paper not found."
          : `LitScout API returned HTTP ${response.status}. Check the instance and token scope.`,
      );
    }
    return z
      .object({ success: z.literal(true), data: z.unknown() })
      .parse(await response.json()).data;
  };
}

async function runEmbeddingsStatus(
  deps: FlowDeps,
  resolved: LitScoutConfig,
): Promise<CommandResult> {
  const request = await apiRequester(deps, resolved);
  const remote = embeddingsStatusSchema.parse(
    await request(embeddingsStatusPath),
  );
  const provider = cliEmbeddingProvider(deps, resolved);
  const providerHealth = provider ? await provider.healthCheck() : null;
  return {
    data: {
      localEnabled: resolved.embeddings.enabled,
      localModel: resolved.embeddings.model,
      localDimensions: resolved.embeddings.dimensions,
      localQuantization: resolved.embeddings.quantization,
      provider: providerHealth,
      remote,
    },
  };
}

async function collectPendingEmbeddings(
  api: FeedApi,
  model: string,
  dims: number,
  quantType: string,
  options: Extract<EmbeddingsCliOptions, { action: "backfill" }>,
) {
  const pending: {
    paperId: string;
    title: string;
    abstract: string | null;
  }[] = [];
  let cursor: string | null = null;
  while (pending.length < options.limit) {
    const remaining = options.limit - pending.length;
    const params = new URLSearchParams({
      modelId: model,
      dims: String(dims),
      quantType,
      limit: String(Math.min(100, remaining)),
    });
    if (options.day) params.set("day", options.day);
    if (options.libraryOnly) params.set("libraryOnly", "true");
    if (cursor) params.set("after", cursor);

    const page = embeddingsMissingResponseSchema.parse(
      await api.get(`${embeddingsMissingPath}?${params}`),
    );
    pending.push(...page.items);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return pending;
}

async function runEmbeddingsBackfill(
  options: Extract<EmbeddingsCliOptions, { action: "backfill" }>,
  deps: FlowDeps,
  resolved: LitScoutConfig,
): Promise<CommandResult> {
  if (!resolved.embeddings.enabled) {
    return {
      data: {
        status: "disabled",
        message:
          "Embeddings are disabled (embeddings.enabled: false). Enable them in litscout.config.ts to backfill.",
      },
      empty: true,
    };
  }
  const provider = cliEmbeddingProvider(deps, resolved);
  if (!provider) {
    throw new UsageError(
      "embeddings.baseUrl is required when embeddings.enabled is true",
    );
  }
  const api = await flowApi(deps, resolved);
  const pending = await collectPendingEmbeddings(
    api,
    provider.model,
    provider.dimensions,
    provider.quantization,
    options,
  );
  if (options.dryRun || pending.length === 0) {
    return {
      data: {
        status: options.dryRun ? "dry-run" : "up-to-date",
        pending: pending.length,
        model: provider.model,
        dimensions: provider.dimensions,
        quantization: provider.quantization,
      },
      empty: pending.length === 0,
    };
  }

  const uploadSize = Math.min(
    resolved.embeddings.batchSize,
    embeddingsBatchMax,
  );
  let accepted = 0;
  let skipped = 0;
  let invalid = 0;
  for (let i = 0; i < pending.length; i += uploadSize) {
    const slice = pending.slice(i, i + uploadSize);
    const texts = slice.map((p) => normalizePaperText(p.title, p.abstract));
    let vectors: Float32Array[];
    try {
      vectors = await provider.embedDocuments(texts);
    } catch (error) {
      const warning =
        "Embedding backfill stopped due to provider error: " +
        (error instanceof Error ? error.message : String(error));
      (deps.flow?.warn ?? console.warn)(warning);
      return {
        data: {
          status: "degraded",
          accepted,
          skipped,
          invalid,
          remaining: pending.length - i,
          warning,
        },
        empty: accepted === 0,
      };
    }

    const payload = {
      embeddings: slice.map((paper, idx) => ({
        paperId: paper.paperId,
        modelId: provider.model,
        dims: provider.dimensions,
        quantType: provider.quantization,
        vectorBase64: base64Encode(
          encodeVector(vectors[idx]!, provider.quantization),
        ),
        textHash: paperTextHash(paper.title, paper.abstract),
      })),
    };
    const reservation = writeReservation(embeddingsIngestPath, payload, 16);
    const uploaded = z
      .object({
        accepted: z.number().int(),
        skipped: z.number().int(),
        invalid: z.array(z.unknown()),
      })
      .parse(await api.write(embeddingsIngestPath, payload, reservation));
    accepted += uploaded.accepted;
    skipped += uploaded.skipped;
    invalid += uploaded.invalid.length;
  }

  return {
    data: {
      status: "ok",
      accepted,
      skipped,
      invalid,
      model: provider.model,
      dimensions: provider.dimensions,
      quantization: provider.quantization,
    },
    empty: accepted === 0 && skipped === 0,
  };
}

/** Run `litscout embeddings status` or `litscout embeddings backfill`. */
export async function embeddingsCommand(
  args: readonly string[],
  deps: FlowDeps,
  config: LitScoutConfig,
): Promise<CommandResult> {
  const options = embeddingsOptions(args);
  const resolved = (await endpointConfig(config, deps.dir)).config;
  return options.action === "status"
    ? runEmbeddingsStatus(deps, resolved)
    : runEmbeddingsBackfill(options, deps, resolved);
}

/** Run `litscout search --semantic <query>` by embedding locally and posting the vector. */
export async function semanticSearchCommand(
  query: string,
  options: { limit: number; libraryOnly: boolean },
  deps: FlowDeps,
  config: LitScoutConfig,
): Promise<CommandResult> {
  const resolved = (await endpointConfig(config, deps.dir)).config;
  const provider = cliEmbeddingProvider(deps, resolved);
  if (!provider) {
    throw new UsageError(
      "Semantic search requires embeddings.enabled: true and embeddings.baseUrl in litscout.config.ts",
    );
  }
  const [queryVec] = await provider.embedQueries([query]);
  const request = await apiRequester(deps, resolved);
  const data = semanticSearchResponseSchema.parse(
    await request(semanticSearchPath, {
      vector: Array.from(queryVec!),
      limit: options.limit,
      libraryOnly: options.libraryOnly,
      modelId: provider.model,
      dims: provider.dimensions,
      quantType: provider.quantization,
    }),
  );
  return { data, empty: data.items.length === 0 };
}

/** Run `litscout similar <paper_id> [--limit N] [--library-only]`. */
export async function similarCommand(
  args: readonly string[],
  deps: SetupDeps,
  config: LitScoutConfig,
): Promise<CommandResult> {
  const options = similarOptions(args);
  const resolved = (await endpointConfig(config, deps.dir)).config;
  const request = await apiRequester(deps, resolved);
  const params = new URLSearchParams({ limit: String(options.limit) });
  if (options.libraryOnly) params.set("libraryOnly", "true");
  if (resolved.embeddings.enabled) {
    params.set("modelId", resolved.embeddings.model);
    params.set("dims", String(resolved.embeddings.dimensions));
    params.set("quantType", resolved.embeddings.quantization);
  }
  const data = similarPapersResponseSchema.parse(
    await request(
      `/papers/${encodeURIComponent(options.paperId)}/similar?${params}`,
    ),
  );
  return { data, empty: data.items.length === 0 };
}

const dayStatePageSchema = z.object({
  items: z.array(
    z.object({
      paperId: z.string(),
      libraryStatus: z.string().nullable().optional(),
      rating: z.string().nullable().optional(),
      skippedAt: z.string().nullable().optional(),
    }),
  ),
  nextCursor: z.string().nullable().optional(),
});

async function loadAllDayStates(api: FeedApi, pastDay: string) {
  const byPaper = new Map<
    string,
    z.output<typeof dayStatePageSchema>["items"][number]
  >();
  let after: string | undefined;
  for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
    const route = after
      ? `/state?day=${pastDay}&limit=100&after=${encodeURIComponent(after)}`
      : `/state?day=${pastDay}&limit=100`;
    const parsed = dayStatePageSchema.safeParse(
      await api.get(route).catch(() => null),
    );
    if (!parsed.success) break;
    for (const item of parsed.data.items) byPaper.set(item.paperId, item);
    if (!parsed.data.nextCursor) break;
    after = parsed.data.nextCursor;
  }
  return byPaper;
}

async function loadJudgedTasteHistory(
  api: FeedApi,
  day: string,
  lookbackDays: number,
  textsToEmbed: Map<string, string>,
): Promise<EvalDayRecord[]> {
  const fromDay = shiftDay(day, -lookbackDays);
  const dayRows = z
    .array(z.object({ day: z.string(), status: z.string() }))
    .parse(await api.get("/feed/days?limit=60"));
  const pastDays = dayRows
    .filter(
      (d) =>
        d.day >= fromDay &&
        d.day < day &&
        !["pending", "empty"].includes(d.status),
    )
    .map((d) => d.day)
    .sort()
    .slice(-14);

  const historyRecords: EvalDayRecord[] = [];
  for (const pastDay of pastDays) {
    const [feed, stateByPaper] = await Promise.all([
      loadFullFeed(api, pastDay).catch(() => null),
      loadAllDayStates(api, pastDay),
    ]);
    if (!feed) continue;
    const labels: EvalLabel[] = [];
    for (const item of feed.items) {
      const st = stateByPaper.get(item.paperId);
      const rel: 0 | 1 | 2 =
        st?.libraryStatus === "to_read" ||
        st?.libraryStatus === "reading" ||
        st?.libraryStatus === "read" ||
        st?.rating === "up"
          ? 2
          : st?.libraryStatus === "saved"
            ? 1
            : 0;
      const skipped = Boolean(st?.skippedAt) || st?.rating === "down";
      const judged = rel >= 1 || skipped;
      if (judged) {
        textsToEmbed.set(
          item.paperId,
          normalizePaperText(item.title, item.abstract),
        );
      }
      labels.push({
        paperId: item.paperId,
        relevance: rel,
        skipped,
        judged,
        labelSource: judged ? "human" : "unknown",
        rescuedFromTier3: false,
        skippedFromTier1: false,
      });
    }
    historyRecords.push(
      evalDayRecordSchema.parse({
        day: pastDay,
        candidates: feed.items.map((item, rankSort) => ({
          paperId: item.paperId,
          title: item.title,
          abstract: item.abstract ?? null,
          topics: item.topics,
          rankSort,
        })),
        labels,
      }),
    );
  }
  return historyRecords;
}

/**
 * Compute opt-in Stage 2 semantic taste pre-ranking scores for today's digest
 * candidates. Degrades cleanly to `undefined` on any provider or network error.
 */
export async function computeSemanticTasteSignals(
  day: string,
  candidates: readonly FeedItem[],
  api: FeedApi,
  deps: FlowDeps,
  config: LitScoutConfig,
): Promise<
  { paperId: string; score: number; mode: "prototype" | "linear" }[] | undefined
> {
  if (!config.embeddings.enabled || !config.embeddings.tasteRanking.enabled) {
    return undefined;
  }
  if (candidates.length === 0) return undefined;
  const provider = cliEmbeddingProvider(deps, config);
  if (!provider) return undefined;

  try {
    const textsToEmbed = new Map<string, string>();
    for (const c of candidates) {
      textsToEmbed.set(c.paperId, normalizePaperText(c.title, c.abstract));
    }
    const historyRecords = await loadJudgedTasteHistory(
      api,
      day,
      config.digest.ratingsLookbackDays,
      textsToEmbed,
    );

    const entries = [...textsToEmbed.entries()];
    const vectors = await provider.embedDocuments(entries.map(([, t]) => t));
    const embeddingMap = new Map<string, Float32Array>();
    for (let i = 0; i < entries.length; i++) {
      embeddingMap.set(entries[i]![0], vectors[i]!);
    }
    const topicTexts = config.topics.map((t) =>
      t.keywords.length ? `${t.name}: ${t.keywords.join(", ")}` : t.name,
    );
    const prototypeVectors = topicTexts.length
      ? await provider.embedDocuments(topicTexts)
      : [];

    const targetRecord = evalDayRecordSchema.parse({
      day,
      candidates: candidates.map((item, rankSort) => ({
        paperId: item.paperId,
        title: item.title,
        abstract: item.abstract ?? null,
        topics: item.topics,
        rankSort,
      })),
      labels: [],
    });

    const ranked = rankSemanticTaste(
      targetRecord,
      historyRecords,
      embeddingMap,
      {
        linearMinLabeled: config.embeddings.tasteRanking.linearMinLabeled,
        halfLifeDays: config.embeddings.tasteRanking.halfLifeDays,
        l2Lambda: config.embeddings.tasteRanking.l2Lambda,
        prototypeVectors,
      },
    );

    return ranked.rankedIds.slice(0, 500).map((paperId) => ({
      paperId,
      score: Math.round((ranked.scores.get(paperId) ?? 0) * 10_000) / 10_000,
      mode: ranked.mode,
    }));
  } catch (error) {
    (deps.flow?.warn ?? console.warn)(
      "Semantic taste pre-ranking unavailable; continuing without embedding scores: " +
        (error instanceof Error ? error.message : String(error)),
    );
    return undefined;
  }
}
