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

export const evalLabelSchema = z.object({
  paperId: z.string(),
  relevance: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  skipped: z.boolean().default(false),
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
export type EvalDayRecord = z.output<typeof evalDayRecordSchema>;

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
