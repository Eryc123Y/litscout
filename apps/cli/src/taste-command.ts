import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { LitScoutConfig } from "@litscout/core";
import type { FeedApi } from "@litscout/pipeline/api";
import { loadFullFeed } from "@litscout/pipeline/read-client";
import { triageQueueSchema } from "@litscout/pipeline/web-contracts";
import {
  checkRegressionGate,
  evalDayRecordSchema,
  runThreeWayBenchmark,
  sanitizeEvalDayRecord,
  type EvalDayRecord,
  type EvalLabel,
} from "@litscout/pipeline/eval/index";
import { UsageError } from "./command-types";
import type { FlowDeps } from "./flow-runtime";
import { readPreferenceProfile } from "./digest-research";

export type TasteOptions =
  | { action: "export"; days: number; out: string }
  | { action: "eval"; dataset: string; out?: string }
  | { action: "reflect"; days: number; dataset?: string; out?: string };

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
      throw new UsageError("Use taste eval --dataset <path> [--out <path>]");
    const out = flagValue(rest, "--out");
    return { action: "eval", dataset, out };
  }
  if (action === "reflect") {
    const daysRaw = flagValue(rest, "--days") ?? "7";
    const days = z.coerce.number().int().min(1).max(90).parse(daysRaw);
    const dataset = flagValue(rest, "--dataset");
    const out = flagValue(rest, "--out");
    return { action: "reflect", days, dataset, out };
  }
  throw new UsageError("Use taste <export|eval|reflect> [options]");
}

const dayListSchema = z.array(
  z.object({
    day: z.string(),
    status: z.string(),
  }),
);

function relevanceOf(readingState?: {
  library?: string | null;
  rating?: string | null;
}): 0 | 1 | 2 {
  if (
    readingState?.library === "to_read" ||
    readingState?.library === "reading" ||
    readingState?.library === "read" ||
    readingState?.rating === "up"
  ) {
    return 2;
  }
  if (readingState?.library === "saved") return 1;
  return 0;
}

async function exportDatasetDays(
  api: FeedApi,
  daysCount: number,
): Promise<EvalDayRecord[]> {
  const list = dayListSchema.parse(await api.get("/feed/days?limit=100"));
  const targets = list
    .filter((d) => !["pending", "empty"].includes(d.status))
    .slice(0, daysCount)
    .map((d) => d.day)
    .sort();

  const records: EvalDayRecord[] = [];
  for (const day of targets) {
    const [feed, triageRaw] = await Promise.all([
      loadFullFeed(api, day),
      api.get(`/feed/days/${day}/triage`).catch(() => null),
    ]);
    const triage = triageRaw ? triageQueueSchema.safeParse(triageRaw) : null;
    const triageMap = new Map(
      (triage?.success ? triage.data.items : []).map((item, idx) => [
        item.paperId,
        { item, idx },
      ]),
    );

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
        triageTier: t?.item.tier ?? null,
        triageOrder: t ? t.idx : null,
      };
    });

    const feedReadingStateSchema = z
      .object({
        library: z.string().nullable().optional(),
        rating: z.string().nullable().optional(),
        skippedAt: z.string().nullable().optional(),
      })
      .optional();

    const labels: EvalLabel[] = feed.items.map((item) => {
      const state = feedReadingStateSchema.safeParse(item.readingState).data;
      const tier = triageMap.get(item.paperId)?.item.tier;
      const rel = relevanceOf(state);
      const skipped = Boolean(state?.skippedAt);
      return {
        paperId: item.paperId,
        relevance: rel,
        skipped,
        rescuedFromTier3: tier === "tier3" && rel >= 1,
        skippedFromTier1: tier === "tier1" && skipped,
        reasonTag: null,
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

  const topTopic = (counts: Map<string, number>, fallback: string) =>
    [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? fallback;

  const fpTopic = topTopic(fpTopics, "incremental papers");
  const fnTopic = topTopic(fnTopics, "core methods");
  const baseLine = currentProfileBody.split("\n")[0] || "# Preference Profile";

  const proposals: ReflectProposal[] = [
    {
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
    },
    {
      id: "prop-boost-fn",
      title: `Boost Tier-3 rescued signals for ${fnTopic}`,
      evidencePaperIds: fnIds.slice(0, 5),
      diff: [
        "--- a/preference-profile.md",
        "+++ b/preference-profile.md",
        "@@ -1,1 +1,2 @@",
        ` ${baseLine}`,
        `++ Promote ${fnTopic} candidates rescued from Tier 3 into Tier 1/2 consideration.`,
      ].join("\n"),
    },
  ];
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
    const report = runThreeWayBenchmark(days);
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
  const gate = checkRegressionGate(
    benchmark.candidateC,
    benchmark.candidateC,
    benchmark.baselineA,
    benchmark.baselineB,
  );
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
    benchmark,
    gate,
    autoApplied: false,
  };
  if (options.out) {
    const outPath = path.resolve(deps.cwd, options.out);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  }
  return report;
}
