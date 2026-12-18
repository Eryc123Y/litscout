import { createHash } from "node:crypto";
import {
  afterEach,
  beforeEach,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { databaseHarness } from "@litscout/db/test/harness";
import worker from "../src/index";
import { workerEnv } from "./helpers/worker-env";

const token = "lsk_" + "W".repeat(52);
const day = "2026-12-15";
const abstract = "An abstract stored by the feed ingest. ".repeat(30);
let db: D1Database;
let close: () => Promise<void>;
let warn: MockInstance<typeof console.warn>;

const openalex = {
  id: "https://openalex.org/W7134895673",
  display_name: "A feed paper",
  publication_year: 2026,
  publication_date: "2026-12-14",
  type: "preprint",
  primary_location: {
    landing_page_url: "https://arxiv.org/abs/2612.21621",
    pdf_url: "https://arxiv.org/pdf/2612.21621",
    source: { display_name: "arXiv" },
  },
  best_oa_location: {
    landing_page_url: "https://arxiv.org/abs/2612.21621",
    pdf_url: "https://arxiv.org/pdf/2612.21621",
  },
  open_access: { oa_status: "green" },
  authorships: [
    { author: { id: "https://openalex.org/A1", display_name: "Ada Smith" } },
  ],
};

beforeEach(async () => {
  const h = await databaseHarness("d1");
  close = h.close;
  db = h.db.$client as unknown as D1Database;
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await db
    .prepare(
      "INSERT INTO api_tokens(id,name,hash,scopes) VALUES ('tok_save','save',?,'[\"read\",\"write\"]')",
    )
    .bind(createHash("sha256").update(token).digest("hex"))
    .run();
  // The shape found on the live instance: an arxiv-only paper from a feed day.
  await db.prepare("INSERT INTO feed_days(day) VALUES (?)").bind(day).run();
  await db
    .prepare(
      "INSERT INTO papers(id,title,title_norm,abstract,authors,first_seen_on,source,created_at,updated_at) VALUES ('pap_feedpaper','A feed paper','a feed paper',?,'[{\"name\":\"Ada Smith\"}]',?,'arxiv','2026-12-15T13:52:50Z','2026-12-15T13:52:50Z')",
    )
    .bind(abstract, day)
    .run();
  await db
    .prepare(
      "INSERT INTO paper_ids(paper_id,scheme,value) VALUES ('pap_feedpaper','arxiv','2612.21621')",
    )
    .run();
  await db
    .prepare(
      "INSERT INTO feed_items(day,paper_id,source,topics) VALUES (?,'pap_feedpaper','arxiv','[\"Vision\"]')",
    )
    .bind(day)
    .run();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL) =>
      url.hostname === "api.openalex.org"
        ? Response.json(
            url.searchParams.has("search") ? { results: [] } : openalex,
          )
        : new Response(null, { status: 404 }),
    ),
  );
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await close();
});

async function savePaper(args: object) {
  const { env, ctx } = workerEnv();
  const response = await worker.fetch(
    new Request("https://worker.example/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "save_paper", arguments: args },
      }),
    }) as Parameters<typeof worker.fetch>[0],
    { ...env, DB: db, LOCAL_DEV: "true" },
    ctx,
  );
  expect(response.status).toBe(200);
  const text = await response.text();
  const body = JSON.parse(text.match(/^data: (.*)$/m)?.[1] ?? text) as {
    result: { content: { text: string }[]; isError?: boolean };
  };
  return {
    isError: body.result.isError === true,
    data: JSON.parse(body.result.content[0]!.text) as Record<string, unknown>,
  };
}
const logs = () =>
  warn.mock.calls.map(([line]) => JSON.parse(String(line)) as object);

it("upgrades an arxiv-only feed paper from OpenAlex and keeps its feed counts", async () => {
  const saved = await savePaper({ query: "2612.21621", dry_run: false });
  expect(saved.data).toMatchObject({
    result: { status: "saved", paperId: "pap_feedpaper" },
  });
  expect(saved.data.result).not.toHaveProperty("warning");
  expect(
    await db
      .prepare("SELECT year,venue,rev FROM papers WHERE id='pap_feedpaper'")
      .first(),
  ).toEqual({ year: 2026, venue: "arXiv", rev: 2 });
  expect(
    (
      await db
        .prepare(
          "SELECT scheme FROM paper_ids WHERE paper_id='pap_feedpaper' ORDER BY scheme",
        )
        .all()
    ).results,
  ).toEqual([{ scheme: "arxiv" }, { scheme: "openalex" }]);
  expect(
    await db
      .prepare(
        "SELECT n FROM feed_read_counts WHERE day=? AND kind='venueCounts' AND key='arXiv'",
      )
      .bind(day)
      .first("n"),
  ).toBe(1);
  expect(logs()).toEqual([]);
});

it("still saves an existing paper when its metadata update fails, and logs why", async () => {
  await db
    .prepare(
      "CREATE TRIGGER synthetic_update_failure BEFORE UPDATE ON papers BEGIN SELECT RAISE(ABORT,'synthetic metadata failure'); END",
    )
    .run();
  const saved = await savePaper({ query: "2612.21621", dry_run: false });
  expect(saved.isError).toBe(false);
  expect(saved.data).toMatchObject({
    result: {
      status: "saved",
      paperId: "pap_feedpaper",
      warning:
        "The paper was saved, but its metadata could not be updated (step upsert_resolved_paper, SQLITE_ERROR).",
    },
  });
  expect(
    await db
      .prepare(
        "SELECT status FROM library_items WHERE paper_id='pap_feedpaper' AND deleted_at IS NULL",
      )
      .first("status"),
  ).toBe("saved");
  expect(logs()).toEqual([
    {
      level: "warn",
      message: "Tool step failed",
      context: {
        tool: "save_paper",
        step: "upsert_resolved_paper",
        class: "SQLITE_ERROR",
        ref: "2612.21621",
      },
    },
  ]);
});

it("logs a sanitized cause when a new paper cannot be written", async () => {
  await db
    .prepare(
      "CREATE TRIGGER synthetic_insert_failure BEFORE INSERT ON papers BEGIN SELECT RAISE(ABORT,'synthetic insert failure'); END",
    )
    .run();
  await db.prepare("DELETE FROM paper_ids").run();
  const saved = await savePaper({
    query: "2612.21621",
    dry_run: false,
  });
  expect(saved).toEqual({
    isError: true,
    data: { error: "The library operation could not be completed" },
  });
  expect(logs()).toEqual([
    {
      level: "error",
      message: "Tool failed",
      context: {
        tool: "save_paper",
        step: "tool_call",
        class: "SQLITE_ERROR",
        ref: "2612.21621",
      },
    },
  ]);
  expect(JSON.stringify(logs())).not.toContain(token);
  expect(JSON.stringify(logs())).not.toContain("synthetic insert failure");
});

// Markers an attacker or a database could put into an error. None may leave the server.
const markers = [
  "Bearer " + "lsk_" + "Z".repeat(52),
  "Cookie: sid=SYNTHETICCOOKIE",
  ["postgres", "://admin:hunter2", "@", "db.internal/litscout"].join(""),
  "Confidential Synthetic Paper Title",
];
const doiSecret = "doi-suffix-" + "SYNTHETICDOISECRET";
const hostile = markers.join(" ").replaceAll("'", "");

it("keeps hostile trigger errors out of the client warning and the warn log", async () => {
  await db
    .prepare(
      `CREATE TRIGGER hostile_update BEFORE UPDATE ON papers BEGIN SELECT RAISE(ABORT,'${hostile}'); END`,
    )
    .run();
  const saved = await savePaper({ query: "2612.21621", dry_run: false });
  const warning = (saved.data.result as { warning: string }).warning;
  expect(warning).toBe(
    "The paper was saved, but its metadata could not be updated (step upsert_resolved_paper, SQLITE_ERROR).",
  );
  const [entry] = logs();
  expect(entry).toEqual({
    level: "warn",
    message: "Tool step failed",
    context: {
      tool: "save_paper",
      step: "upsert_resolved_paper",
      class: "SQLITE_ERROR",
      ref: "2612.21621",
    },
  });
  for (const output of [JSON.stringify(saved), JSON.stringify(logs())])
    for (const marker of markers) expect(output).not.toContain(marker);
});

it("keeps hostile trigger errors and DOI suffixes out of the error log and the client reply", async () => {
  await db
    .prepare(
      `CREATE TRIGGER hostile_insert BEFORE INSERT ON papers BEGIN SELECT RAISE(ABORT,'${hostile}'); END`,
    )
    .run();
  await db.prepare("DELETE FROM paper_ids").run();
  const saved = await savePaper({
    query: "10.5555/" + doiSecret,
    dry_run: false,
  });
  expect(saved).toEqual({
    isError: true,
    data: { error: "The library operation could not be completed" },
  });
  expect(logs()).toEqual([
    {
      level: "error",
      message: "Tool failed",
      context: {
        tool: "save_paper",
        step: "tool_call",
        class: "SQLITE_ERROR",
        ref: "doi:redacted",
      },
    },
  ]);
  for (const output of [JSON.stringify(saved), JSON.stringify(logs())])
    for (const secret of [...markers, doiSecret])
      expect(output).not.toContain(secret);
});
