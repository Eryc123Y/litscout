import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { databaseHarness } from "./harness";
import { upsertResolvedPaper } from "../src/papers";

const day = "2026-12-15";
const abstract = "An abstract that was stored by the feed ingest. ".repeat(20);

describe.each(["sqlite", "d1"] as const)(
  "resolved save of a feed paper (%s)",
  (backend) => {
    it("upgrades an arxiv-only feed paper with OpenAlex metadata", async () => {
      const { db, close } = await databaseHarness(backend);
      try {
        await db.run(sql`INSERT INTO feed_days(day) VALUES (${day})`);
        await db.run(
          sql`INSERT INTO papers(id,title,title_norm,abstract,authors,first_seen_on,source,created_at,updated_at)
          VALUES ('pap_feed','A feed paper','a feed paper',${abstract},'[{"name":"Ada Smith"}]',${day},'arxiv','2026-12-15T13:52:50Z','2026-12-15T13:52:50Z')`,
        );
        await db.run(
          sql`INSERT INTO paper_ids(paper_id,scheme,value) VALUES ('pap_feed','arxiv','2612.21621')`,
        );
        await db.run(
          sql`INSERT INTO feed_items(day,paper_id,source,topics,shortlisted) VALUES (${day},'pap_feed','arxiv','["Vision"]',0)`,
        );
        const result = await upsertResolvedPaper(db, {
          title: "A feed paper",
          authors: [{ name: "Ada Smith" }],
          year: 2026,
          venue: "arXiv",
          source: "openalex",
          identifiers: [
            { scheme: "arxiv", value: "2612.21621" },
            { scheme: "openalex", value: "W7134895673" },
          ],
          links: [
            {
              kind: "pdf_oa",
              url: "https://arxiv.org/pdf/2612.21621",
              oaStatus: "green",
            },
            { kind: "pdf_arxiv", url: "https://arxiv.org/pdf/2612.21621" },
          ],
        });
        expect(result.ok).toBe(true);
        expect(
          await db.all(
            sql`SELECT id,year,venue,rev FROM papers WHERE id='pap_feed'`,
          ),
        ).toEqual([{ id: "pap_feed", year: 2026, venue: "arXiv", rev: 2 }]);
        expect(
          await db.all(
            sql`SELECT scheme FROM paper_ids WHERE paper_id='pap_feed' ORDER BY scheme`,
          ),
        ).toEqual([{ scheme: "arxiv" }, { scheme: "openalex" }]);
        const counts = await db.all<{ kind: string; key: string; n: number }>(
          sql`SELECT kind,key,n FROM feed_read_counts WHERE day=${day} AND n<>0 ORDER BY kind,key`,
        );
        expect(counts).toEqual(
          expect.arrayContaining([
            { kind: "total", key: "", n: 1 },
            { kind: "venueCounts", key: "arXiv", n: 1 },
          ]),
        );
        expect(counts.some((c) => c.kind === "noAbstract")).toBe(false);
      } finally {
        await close();
      }
    });
  },
);
