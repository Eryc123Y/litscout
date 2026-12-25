import { z } from "zod";
import { daySchema } from "../contracts/index";

export const evalCandidateSchema = z.object({
  paperId: z.string(),
  title: z.string(),
  abstract: z.string().nullable().default(null),
  tldr: z.string().default(""),
  topics: z.array(z.string()).default([]),
  source: z.string().default("arxiv"),
  venue: z.string().nullable().default(null),
  hfUpvotes: z.number().int().nullable().default(null),
  hasCode: z.boolean().default(false),
  inRadar: z.boolean().default(false),
  inPick: z.boolean().default(false),
  rankSort: z.number().int().default(0),
  triageTier: z.enum(["tier1", "tier2", "tier3"]).nullable().optional(),
  triageOrder: z.number().int().nullable().optional(),
});

export const evalLabelSourceSchema = z.enum(["human", "automated", "unknown"]);

export const evalLabelSchema = z.object({
  paperId: z.string(),
  relevance: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  skipped: z.boolean().default(false),
  /**
   * True when the reader recorded an explicit judgment (positive save/to_read/rating
   * or explicit skip/negative rating). Unjudged papers (`false`) must never be
   * treated as negative training examples.
   */
  judged: z.boolean().optional(),
  /** Provenance of the label so automated/unknown annotations stay separated from human decisions. */
  labelSource: evalLabelSourceSchema.optional(),
  rescuedFromTier3: z.boolean().default(false),
  skippedFromTier1: z.boolean().default(false),
  reasonTag: z.string().nullable().optional(),
});

export const evalDayRecordSchema = z.object({
  day: daySchema,
  candidates: z.array(evalCandidateSchema),
  labels: z.array(evalLabelSchema),
});

export type EvalCandidate = z.output<typeof evalCandidateSchema>;
export type EvalLabel = z.output<typeof evalLabelSchema>;
export type EvalLabelSource = z.output<typeof evalLabelSourceSchema>;
export type EvalDayRecord = z.output<typeof evalDayRecordSchema>;

/**
 * Determine whether a label represents an explicit judgment rather than an
 * unjudged/unseen candidate. Backward-compatible with legacy JSONL records that
 * omitted `judged`.
 */
export function isJudgedLabel(label: EvalLabel | undefined): boolean {
  if (!label) return false;
  if (label.judged !== undefined) return label.judged;
  return (
    label.relevance >= 1 ||
    label.skipped ||
    label.skippedFromTier1 ||
    label.rescuedFromTier3
  );
}

/** True when a label is explicitly judged and not marked automated. */
export function isHumanVerifiedLabel(label: EvalLabel | undefined): boolean {
  return isJudgedLabel(label) && label?.labelSource !== "automated";
}

/** Strips any post-decision fields from candidates to enforce zero-leakage evaluation. */
export function sanitizeEvalDayRecord(input: {
  day: string;
  candidates: readonly Record<string, unknown>[];
  labels: readonly EvalLabel[];
}): EvalDayRecord {
  return evalDayRecordSchema.parse({
    day: input.day,
    candidates: input.candidates.map((c) => evalCandidateSchema.parse(c)),
    labels: input.labels,
  });
}
