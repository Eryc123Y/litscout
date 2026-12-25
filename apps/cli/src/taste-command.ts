import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { LitScoutConfig } from "@litscout/core";
import type { FeedApi } from "@litscout/pipeline/api";
import { loadFullFeed } from "@litscout/pipeline/read-client";
import {
  statePageSchema,
  type ReadingState,
} from "@litscout/pipeline/library-contracts";
import { triageQueueSchema } from "@litscout/pipeline/web-contracts";
import {
  checkRegressionGate,
  evalDayRecordSchema,
  runThreeWayBenchmark,
  sanitizeEvalDayRecord,
  type EvalDayRecord,
  type EvalLabel,
} from "@litscout/pipeline/eval/index";
import { truncateAndNormalize } from "@litscout/pipeline/embeddings/vectors";
import { UsageError } from "./command-types";
import type { FlowDeps } from "./flow-runtime";
import { readPreferenceProfile } from "./digest-research";

export type TasteOptions =
  | { action: "export"; days: number; out: string }
  | { action: "eval"; dataset: string; embeddings?: string; out?: string }
  | {
      action: "reflect";
      days: number;
      dataset?: string;
      candidateDataset?: string;
      out?: string;
    };

function flagValue(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  const val = args[idx + 1];
  if (!val || val.startsWith("--"))
    throw new UsageError(`Missing value for ${name}`);
  return val;
}

export function tasteOptions(args: readonly string[]): TasteOptions {
  const [action, ...rest] = args;
  if (action === "export") {
    const daysRaw = flagValue(rest, "--days") ?? "30";
    const days = z.coerce.number().int().min(1).max(365).parse(daysRaw);
    const out = flagValue(rest, "--out");
    if (!out) throw new UsageError("Use taste export [--days N] --out <path>");
    return { action: "export", days, out };
  }
  if (action === "eval") {
    const dataset = flagValue(rest, "--dataset");
    if (!dataset)
      throw new UsageError(
        "Use taste eval --dataset <path> [--embeddings <path>] [--out <path>]",
      );
    const embeddings = flagValue(rest, "--embeddings");
    const out = flagValue(rest, "--out");
    return { action: "eval", dataset, embeddings, out };
  }
  if (action === "reflect") {
    const daysRaw = flagValue(rest, "--days") ?? "7";
    const days = z.coerce.number().int().min(1).max(90).parse(daysRaw);
    const dataset = flagValue(rest, "--dataset");
    const candidateDataset = flagValue(rest, "--candidate-dataset");
    const out = flagValue(rest, "--out");
    return { action: "reflect", days, dataset, candidateDataset, out };
  }
  throw new UsageError("Use taste <export|eval|reflect> [options]");
}

const dayListSchema = z.array(
  z.object({
    day: z.string(),
    status: z.string(),
  }),
);

const opsAnchorsSchema = z
  .object({
    anchors: z
      .array(
        z.object({
          paperId: z.string(),
          reasonTag: z.string().nullable().optional(),
        }),
      )
      .default([]),
  })
  .default({ anchors: [] });

function relevanceOf(state?: {
  libraryStatus?: string | null;
  rating?: string | null;
}): 0 | 1 | 2 {
  if (
    state?.libraryStatus === "to_read" ||
    state?.libraryStatus === "reading" ||
    state?.libraryStatus === "read" ||
    state?.rating === "up"
  ) {
    return 2;
  }
  if (state?.libraryStatus === "saved") return 1;
  return 0;
}

async function listRecentActiveDays(api: FeedApi, daysCount: number) {
  const collected: string[] = [];
  let before: string | undefined;
  for (let page = 0; page < 10 && collected.length < daysCount; page++) {
    const route = before
      ? `/feed/days?limit=100&before=${encodeURIComponent(before)}`
      : "/feed/days?limit=100";
    const batch = dayListSchema.parse(await api.get(route));
    if (!batch.length) break;
    for (const d of batch) {
      if (!["pending", "empty"].includes(d.status)) {
        collected.push(d.day);
        if (collected.length >= daysCount) break;
      }
    }
    if (batch.length < 100) break;
    before = batch.at(-1)!.day;
  }
  return collected.sort();
}

async function fetchDayStates(
  api: FeedApi,
  day: string,
): Promise<Map<string, ReadingState>> {
  const byPaper = new Map<string, ReadingState>();
  let after: string | undefined;
  for (;;) {
    const route = after
      ? `/state?day=${day}&limit=100&after=${encodeURIComponent(after)}`
      : `/state?day=${day}&limit=100`;
    const page = statePageSchema.parse(await api.get(route));
    for (const item of page.items) byPaper.set(item.paperId, item);
    if (!page.nextCursor) break;
    after = page.nextCursor;
  }
  return byPaper;
}

async function exportDatasetDays(
  api: FeedApi,
  daysCount: number,
): Promise<EvalDayRecord[]> {
  const targets = await listRecentActiveDays(api, daysCount);

  const records: EvalDayRecord[] = [];
  for (const day of targets) {
    const [feed, triageRaw, stateByPaper, opsRaw] = await Promise.all([
      loadFullFeed(api, day),
      api.get(`/feed/days/${day}/triage`).catch(() => null),
      fetchDayStates(api, day).catch(() => new Map<string, ReadingState>()),
      api
        .get(
          `/operations?from=${day}&to=${day}&includeAnchors=1&anchorsLimit=100`,
        )
        .catch(() => null),
    ]);
    const triage = triageRaw ? triageQueueSchema.safeParse(triageRaw) : null;
    const isTiered = Boolean(triage?.success && triage.data.tiered);
    const triageMap = new Map(
      (triage?.success ? triage.data.items : []).map((item, idx) => [
        item.paperId,
        { item, idx },
      ]),
    );
    const reasonTags = new Map<string, string | null>();
    const ops = opsAnchorsSchema.safeParse(opsRaw);
    if (ops.success) {
      for (const a of ops.data.anchors) {
        if (a.reasonTag) reasonTags.set(a.paperId, a.reasonTag);
      }
    }

    const candidates = feed.items.map((item, rankSort) => {
      const t = triageMap.get(item.paperId);
      const tldr =
        item.summaries.find((s) => s.lang === "en")?.content.tldr ??
        item.summaries[0]?.content.tldr ??
        "";
      return {
        paperId: item.paperId,
        title: item.title,
        abstract: item.abstract ?? null,
        tldr,
        topics: item.topics,
        source: item.source,
        venue: item.venue ?? null,
        hfUpvotes: item.hfUpvotes ?? null,
        hasCode: item.links.some((l) => l.kind === "code"),
        inRadar: t?.item.reason === "radar",
        inPick: t?.item.reason === "pick",
        rankSort,
        triageTier: isTiered ? (t?.item.tier ?? null) : null,
        triageOrder: isTiered && t ? t.idx : null,
      };
    });

    const labels: EvalLabel[] = feed.items.map((item) => {
      const state = stateByPaper.get(item.paperId);
      const tier = isTiered
        ? triageMap.get(item.paperId)?.item.tier
        : undefined;
      const rel = relevanceOf(state);
      // Gate 0 label hygiene: separate explicit negatives (skip / thumbs-down)
      // from unjudged items so unseen papers are never treated as negatives.
      const skipped = Boolean(state?.skippedAt) || state?.rating === "down";
      const judged = rel >= 1 || skipped;
      return {
        paperId: item.paperId,
        relevance: rel,
        skipped,
        judged,
        labelSource: judged ? "human" : "unknown",
        rescuedFromTier3: tier === "tier3" && rel >= 1,
        skippedFromTier1: tier === "tier1" && skipped,
        reasonTag: reasonTags.get(item.paperId) ?? null,
      };
    });

    records.push(sanitizeEvalDayRecord({ day, candidates, labels }));
  }
  return records;
}

export async function readEvalDataset(file: string): Promise<EvalDayRecord[]> {
  const raw = await readFile(file, "utf8");
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => evalDayRecordSchema.parse(JSON.parse(line)))
    .sort((a, b) => a.day.localeCompare(b.day));
}

const embeddingLineSchema = z.object({
  paperId: z.string().min(1),
  vector: z.array(z.number().finite()).min(1),
});

/** Load paper embeddings from either a JSON map (`{ paperId: number[] }`) or JSONL file. */
export async function readEvalEmbeddings(
  file: string,
): Promise<Map<string, Float32Array>> {
  const raw = (await readFile(file, "utf8")).trim();
  const map = new Map<string, Float32Array>();
  if (!raw) return map;
  if (raw.startsWith("{") && !raw.includes("\n")) {
    const parsed = JSON.parse(raw) as unknown;
    const single = embeddingLineSchema.safeParse(parsed);
    if (single.success) {
      map.set(single.data.paperId, truncateAndNormalize(single.data.vector));
      return map;
    }
    const record = z
      .record(z.string(), z.array(z.number().finite()).min(1))
      .parse(parsed);
    for (const [paperId, vec] of Object.entries(record)) {
      map.set(paperId, truncateAndNormalize(vec));
    }
    return map;
  }
  try {
    const record = z
      .record(z.string(), z.array(z.number().finite()).min(1))
      .safeParse(JSON.parse(raw));
    if (record.success) {
      for (const [paperId, vec] of Object.entries(record.data)) {
        map.set(paperId, truncateAndNormalize(vec));
      }
      return map;
    }
  } catch {
    // Fall through to JSONL parsing.
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const row = embeddingLineSchema.parse(JSON.parse(trimmed));
    map.set(row.paperId, truncateAndNormalize(row.vector));
  }
  return map;
}

export type ReflectProposal = {
  id: string;
  title: string;
  diff: string;
  evidencePaperIds: string[];
};

function buildReflectProposals(
  recentDays: readonly EvalDayRecord[],
  currentProfileBody: string,
): ReflectProposal[] {
  const fpIds: string[] = [];
  const fnIds: string[] = [];
  const fpTopics = new Map<string, number>();
  const fnTopics = new Map<string, number>();

  for (const d of recentDays) {
    const byId = new Map(d.candidates.map((c) => [c.paperId, c]));
    for (const label of d.labels) {
      const cand = byId.get(label.paperId);
      if (!cand) continue;
      if (label.skippedFromTier1) {
        fpIds.push(label.paperId);
        for (const t of cand.topics)
          fpTopics.set(t, (fpTopics.get(t) ?? 0) + 1);
      }
      if (label.rescuedFromTier3) {
        fnIds.push(label.paperId);
        for (const t of cand.topics)
          fnTopics.set(t, (fnTopics.get(t) ?? 0) + 1);
      }
    }
  }

  if (fpIds.length === 0 && fnIds.length === 0) return [];

  const topTopic = (counts: Map<string, number>, fallback: string) =>
    [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? fallback;

  const fpTopic = topTopic(fpTopics, "incremental papers");
  const fnTopic = topTopic(fnTopics, "core methods");
  const baseLine = currentProfileBody.split("\n")[0] || "# Preference Profile";

  const proposals: ReflectProposal[] = [];
  if (fpIds.length > 0) {
    proposals.push({
      id: "prop-demote-fp",
      title: `Tighten Tier-1 exclusion for ${fpTopic}`,
      evidencePaperIds: fpIds.slice(0, 5),
      diff: [
        "--- a/preference-profile.md",
        "+++ b/preference-profile.md",
        "@@ -1,1 +1,2 @@",
        ` ${baseLine}`,
        `+- Demote ${fpTopic} unless accompanied by reproducible code or direct baseline comparisons.`,
      ].join("\n"),
    });
  }
  if (fnIds.length > 0) {
    proposals.push({
      id: "prop-boost-fn",
      title: `Boost Tier-3 rescued signals for ${fnTopic}`,
      evidencePaperIds: fnIds.slice(0, 5),
      diff: [
        "--- a/preference-profile.md",
        "+++ b/preference-profile.md",
        "@@ -1,1 +1,2 @@",
        ` ${baseLine}`,
        `+ Promote ${fnTopic} candidates rescued from Tier 3 into Tier 1/2 consideration.`,
      ].join("\n"),
    });
  }
  return proposals;
}

export async function tasteCommand(
  args: readonly string[],
  api: FeedApi | undefined,
  deps: FlowDeps,
  config: LitScoutConfig,
) {
  const options = tasteOptions(args);
  const base = deps.configDir ?? deps.cwd;

  if (options.action === "export") {
    if (!api) throw new UsageError("taste export requires an API connection");
    const records = await exportDatasetDays(api, options.days);
    const outPath = path.resolve(deps.cwd, options.out);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(
      outPath,
      records.map((r) => JSON.stringify(r)).join("\n") +
        (records.length ? "\n" : ""),
      "utf8",
    );
    return {
      status: "exported",
      days: records.length,
      out: outPath,
    };
  }

  if (options.action === "eval") {
    const days = await readEvalDataset(path.resolve(deps.cwd, options.dataset));
    const embeddings = options.embeddings
      ? await readEvalEmbeddings(path.resolve(deps.cwd, options.embeddings))
      : undefined;
    const report = runThreeWayBenchmark(days, {
      ...(embeddings
        ? {
            embeddings,
            semanticOptions: {
              linearMinLabeled: config.embeddings.tasteRanking.linearMinLabeled,
              halfLifeDays: config.embeddings.tasteRanking.halfLifeDays,
              l2Lambda: config.embeddings.tasteRanking.l2Lambda,
            },
          }
        : {}),
    });
    if (options.out) {
      const outPath = path.resolve(deps.cwd, options.out);
      await mkdir(path.dirname(outPath), { recursive: true });
      await writeFile(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    }
    return { status: "ok", ...report };
  }

  // reflect
  const days = options.dataset
    ? await readEvalDataset(path.resolve(deps.cwd, options.dataset))
    : api
      ? await exportDatasetDays(api, Math.max(options.days, 14))
      : [];
  const recent = days.slice(-options.days);
  const profile = await readPreferenceProfile(
    config.digest.preferenceProfile,
    base,
  ).catch(() => undefined);

  const proposals = buildReflectProposals(recent, profile?.body ?? "");
  const benchmark = runThreeWayBenchmark(days);
  const candidateBench = options.candidateDataset
    ? runThreeWayBenchmark(
        await readEvalDataset(path.resolve(deps.cwd, options.candidateDataset)),
      )
    : undefined;
  const gate = candidateBench
    ? checkRegressionGate(
        benchmark.candidateC,
        candidateBench.candidateC,
        benchmark.baselineA,
        benchmark.baselineB,
      )
    : null;
  const gateStatus = gate
    ? gate.passed
      ? "passed"
      : "failed"
    : "pending_candidate_eval";
  const tier1FalsePositives = recent.reduce(
    (sum, d) => sum + d.labels.filter((l) => l.skippedFromTier1).length,
    0,
  );
  const tier3Rescues = recent.reduce(
    (sum, d) => sum + d.labels.filter((l) => l.rescuedFromTier3).length,
    0,
  );

  const report = {
    status: "ok",
    windowDays: recent.length,
    tier1FalsePositives,
    tier3Rescues,
    proposals,
    ...(proposals.length === 0
      ? { note: "No Tier-1 false positives or Tier-3 rescues in window." }
      : {}),
    benchmark,
    gate,
    gateStatus,
    autoApplied: false,
  };
  if (options.out) {
    const outPath = path.resolve(deps.cwd, options.out);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  }
  return report;
}
