import { decodeRow } from "./database";
import { type IngestDatabase } from "./ingest-store";
export { readDayPage as readFeedDay, readPaper } from "./bounded-read";
export async function readDigest(
  db: IngestDatabase,
  day: string,
  lang: string,
  kind: string,
) {
  const row = await db
    .prepare("SELECT * FROM digests WHERE day=? AND lang=? AND kind=?")
    .bind(day, lang, kind)
    .first<Record<string, unknown>>();
  return row ? decodeRow(row) : null;
}
export type AnchorExampleRow = {
  paperId: string;
  title: string;
  topics: string[];
  tldr: string;
  signal: "positive" | "rescue_fn" | "tier1_fp";
  reasonTag: string | null;
};

const parseTopics = (raw: unknown): string[] => {
  if (Array.isArray(raw))
    return raw.filter((v): v is string => typeof v === "string");
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter((v): v is string => typeof v === "string")
        : [];
    } catch {
      return [];
    }
  }
  return [];
};

const clipTldr = (raw: unknown) => {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  return trimmed.length > 240 ? trimmed.slice(0, 239) + "…" : trimmed;
};

export async function readAnchorExamples(
  db: IngestDatabase,
  from: string,
  to: string,
  limit = 30,
): Promise<AnchorExampleRow[]> {
  if (limit <= 0) return [];
  const sampleLimit = Math.min(limit * 2, 200);
  const [skipRows, saveRows, libraryRows] = await db.batch([
    db
      .prepare(
        `SELECT e.paper_id, p.title, e.reason_tag,
          (SELECT f.topics FROM feed_items f WHERE f.paper_id=e.paper_id ORDER BY f.day DESC LIMIT 1) AS topics,
          (SELECT json_extract(s.content,'$.tldr') FROM summaries s WHERE s.paper_id=e.paper_id AND s.kind='five_part' ORDER BY (s.lang='en') DESC LIMIT 1) AS tldr
         FROM events e
         JOIN papers p ON p.id=e.paper_id AND p.deleted_at IS NULL
         JOIN paper_state ps ON ps.user_id='u_owner' AND ps.paper_id=e.paper_id AND ps.deleted_at IS NULL AND ps.skipped_at IS NOT NULL
         WHERE e.user_id='u_owner' AND e.day>=? AND e.day<=? AND e.kind='skip' AND e.triage_tier='tier1'
           AND NOT EXISTS (SELECT 1 FROM library_items l WHERE l.user_id='u_owner' AND l.paper_id=e.paper_id AND l.deleted_at IS NULL)
         ORDER BY e.at DESC, e.id DESC
         LIMIT ?`,
      )
      .bind(from, to, sampleLimit),
    db
      .prepare(
        `SELECT e.paper_id, p.title, e.triage_tier, e.reason_tag,
          (SELECT f.topics FROM feed_items f WHERE f.paper_id=e.paper_id ORDER BY f.day DESC LIMIT 1) AS topics,
          (SELECT json_extract(s.content,'$.tldr') FROM summaries s WHERE s.paper_id=e.paper_id AND s.kind='five_part' ORDER BY (s.lang='en') DESC LIMIT 1) AS tldr
         FROM events e
         JOIN papers p ON p.id=e.paper_id AND p.deleted_at IS NULL
         JOIN library_items l ON l.user_id='u_owner' AND l.paper_id=e.paper_id AND l.deleted_at IS NULL
         WHERE e.user_id='u_owner' AND e.day>=? AND e.day<=? AND e.kind='save'
         ORDER BY e.at DESC, e.id DESC
         LIMIT ?`,
      )
      .bind(from, to, sampleLimit),
    db
      .prepare(
        `SELECT l.paper_id, p.title,
          (SELECT f.topics FROM feed_items f WHERE f.paper_id=l.paper_id ORDER BY f.day DESC LIMIT 1) AS topics,
          (SELECT json_extract(s.content,'$.tldr') FROM summaries s WHERE s.paper_id=l.paper_id AND s.kind='five_part' ORDER BY (s.lang='en') DESC LIMIT 1) AS tldr
         FROM library_items l
         JOIN papers p ON p.id=l.paper_id AND p.deleted_at IS NULL
         WHERE l.user_id='u_owner' AND l.deleted_at IS NULL
           AND l.status IN ('to_read','saved','reading','read')
           AND substr(l.added_at,1,10)>=? AND substr(l.added_at,1,10)<=?
         ORDER BY l.added_at DESC, l.paper_id DESC
         LIMIT ?`,
      )
      .bind(from, to, limit),
  ]);
  const seen = new Map<string, AnchorExampleRow>();
  // Active library saves (rescue_fn / positive) always outrank older tier1_fp skips.
  const priority = { rescue_fn: 3, positive: 2, tier1_fp: 1 } as const;
  const record = (row: AnchorExampleRow) => {
    const prev = seen.get(row.paperId);
    if (!prev || priority[row.signal] > priority[prev.signal])
      seen.set(row.paperId, row);
  };
  for (const r of skipRows!.results as Record<string, unknown>[]) {
    record({
      paperId: String(r.paper_id),
      title: String(r.title ?? ""),
      topics: parseTopics(r.topics).slice(0, 20),
      tldr: clipTldr(r.tldr),
      signal: "tier1_fp",
      reasonTag: r.reason_tag ? String(r.reason_tag) : null,
    });
  }
  for (const r of saveRows!.results as Record<string, unknown>[]) {
    const tier = r.triage_tier ? String(r.triage_tier) : null;
    record({
      paperId: String(r.paper_id),
      title: String(r.title ?? ""),
      topics: parseTopics(r.topics).slice(0, 20),
      tldr: clipTldr(r.tldr),
      signal: tier === "tier3" ? "rescue_fn" : "positive",
      reasonTag: r.reason_tag ? String(r.reason_tag) : null,
    });
  }
  for (const r of libraryRows!.results as Record<string, unknown>[]) {
    record({
      paperId: String(r.paper_id),
      title: String(r.title ?? ""),
      topics: parseTopics(r.topics).slice(0, 20),
      tldr: clipTldr(r.tldr),
      signal: "positive",
      reasonTag: null,
    });
  }
  return [...seen.values()].slice(0, limit);
}

export async function readOperations(
  db: IngestDatabase,
  from: string,
  to: string,
  options: { includeAnchors?: boolean; anchorsLimit?: number } = {},
) {
  const results = await db.batch([
    db
      .prepare("SELECT * FROM runs WHERE day>=? AND day<=? ORDER BY started_at")
      .bind(from, to),
    db
      .prepare(
        "SELECT id,paper_id,day,kind,CASE WHEN source LIKE 'mcp:%' THEN source || ' (unverified)' ELSE source END AS source,at FROM events WHERE user_id='u_owner' AND day>=? AND day<=? AND kind IN ('rate_up','rate_down','rate_clear') ORDER BY at",
      )
      .bind(from, to),
    db
      .prepare(
        "SELECT * FROM radar_grades WHERE day>=? AND day<=? ORDER BY day,paper_id",
      )
      .bind(from, to),
    db
      .prepare(
        "SELECT id,paper_id,found_on,\"where\",coalesce(note,'') AS note FROM missed WHERE found_on>=? AND found_on<=? AND deleted_at IS NULL ORDER BY found_on",
      )
      .bind(from, to),
  ]);
  const base = Object.fromEntries(
    ["runs", "ratings", "radar", "missed"].map((key, i) => [
      key,
      results[i]!.results.map((r) => decodeRow(r as Record<string, unknown>)),
    ]),
  );
  if (!options.includeAnchors) return base;
  return {
    ...base,
    anchors: await readAnchorExamples(db, from, to, options.anchorsLimit),
  };
}
