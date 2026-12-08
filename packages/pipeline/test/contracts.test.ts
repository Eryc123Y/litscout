import { expect, it } from "vitest";
import {
  contracts,
  schemas,
  paperSchema,
  summarySchema,
  digestSchema,
  digestRecordSchema,
  triagePlanSchema,
} from "../src/contracts/index";
import { triageQueueSchema } from "../src/web-contracts";
import {
  librarySource,
  eventKind,
  addPaperInput,
  eventInput,
} from "../src/library-contracts";
it("publishes JSON Schema for all input and output contracts", () => {
  const json = contracts();
  for (const key of Object.keys(schemas))
    expect(json[key]).toHaveProperty("$schema");
  expect(Object.keys(json).length).toBeGreaterThan(12);
});
it("validates paper metadata and rejects invalid dates, identifiers, limits and unknown keys", () => {
  const paper = {
    key: "2611.00001",
    title: "Stereo",
    authors: ["A"],
    source: "arxiv",
    identifiers: [{ scheme: "arxiv", value: "2611.00001" }],
  };
  expect(paperSchema.parse(paper).categories).toEqual([]);
  for (const value of [
    { ...paper, title: "" },
    { ...paper, publishedOn: "bad" },
    { ...paper, secret: true },
    { ...paper, identifiers: [] },
  ])
    expect(paperSchema.safeParse(value).success).toBe(false);
  expect(
    schemas.papers.safeParse({
      day: "2026-11-17",
      papers: Array(101).fill(paper),
    }).success,
  ).toBe(false);
  expect(
    schemas.summaries.safeParse({ summaries: Array(101).fill({}) }).success,
  ).toBe(false);
});
it("requires all five nonblank fields and checks radar full-text claims", () => {
  expect(
    summarySchema.safeParse({ paperId: "pap_test", content: { tldr: "one" } })
      .success,
  ).toBe(false);
  const draft = {
    day: "2026-11-17",
    topics: {},
    radar: [
      {
        paperId: "pap_one",
        level: "high",
        reason: "test",
        fullTextRead: false,
      },
    ],
  };
  expect(digestSchema.safeParse(draft).success).toBe(false);
  expect(
    digestSchema.safeParse({
      ...draft,
      radar: [{ ...draft.radar[0], fullTextRead: true }],
    }).success,
  ).toBe(true);
});
it("supports triagePlan, preferenceProfile, anchorExamples, and triage feedback contracts backward-compatibly", () => {
  const plan = triagePlanSchema.parse({
    preferenceVersion: "a1b2c3d4e5f6",
    items: [
      {
        paperId: "pap_1",
        tier: "tier1",
        rationale: "Strong match for stereo geometry.",
      },
      {
        paperId: "pap_2",
        tier: "tier2",
        isExploration: true,
        rationale: "Exploration slot in neural rendering.",
      },
    ],
  });
  expect(plan.items[0]?.isExploration).toBe(false);
  expect(
    digestSchema.safeParse({
      day: "2026-11-17",
      triagePlan: plan,
      preferenceVersion: "a1b2c3d4e5f6",
    }).success,
  ).toBe(true);
  expect(
    digestRecordSchema.safeParse({
      day: "2026-11-17",
      bodyMd: "# Daily",
    }).success,
  ).toBe(true);
  expect(
    schemas.context.safeParse({
      day: "2026-11-17",
      lang: "en",
      candidates: [],
      all: [],
      briefs: [],
      ratings: [],
      radar: [],
      preferenceProfile: {
        version: "a1b2c3d4e5f6",
        body: "Prefer 3D reconstruction papers.",
      },
      anchorExamples: [
        {
          paperId: "pap_1",
          title: "Stereo Paper",
          topics: ["Vision"],
          signal: "rescue_fn",
          reasonTag: "key_method",
        },
      ],
    }).success,
  ).toBe(true);
  expect(
    triageQueueSchema.safeParse({
      day: "2026-11-17",
      items: [],
      toRead: 0,
      preferenceVersion: "a1b2c3d4e5f6",
      tiered: true,
    }).success,
  ).toBe(true);
  expect(librarySource.parse("triage")).toBe("triage");
  expect(eventKind.parse("library_transition")).toBe("library_transition");
  expect(
    addPaperInput.parse({
      paperId: "pap_1",
      source: "triage",
      status: "to_read",
      triageTier: "tier3",
      reasonTag: "key_method",
      isExploration: false,
    }).triageTier,
  ).toBe("tier3");
  expect(
    eventInput.parse({
      paperId: "pap_1",
      source: "triage",
      kind: "skip",
      triageTier: "tier1",
      reasonTag: "off_topic",
    }).reasonTag,
  ).toBe("off_topic");
});
