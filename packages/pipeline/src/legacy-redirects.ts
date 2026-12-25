/**
 * Canonical redirect map for legacy Daily arXiv (LitScout Daily) URLs, query
 * modes, hash deep links, paper identifiers, and opt-in retired hostnames.
 *
 * Shared by the Worker HTTP middleware (`apps/worker/src/legacy-redirects.ts`)
 * and the React reader (`apps/web/src/model.ts`) so every legacy link format
 * resolves deterministically from one self-contained specification.
 */

import { httpsBrowserOrigin } from "@litscout/core/config";
import { normalizeDoi } from "@litscout/core/normalize";
import { daySchema } from "./contracts/index";

/** Hash parameter names produced or accepted by the legacy reading page. */
export const LEGACY_HASH_KEYS = [
  "day",
  "from",
  "topic",
  "paper",
  "venue",
  "type",
  "area",
  "code",
  "free",
  "category",
  "stream",
  "week",
] as const;

/**
 * Fixed pseudo-topics from the legacy page (`js/filters.js` FIXED_TOPICS and
 * `summaries/digest.py` `topic="all"`). None of these names a real configured
 * topic in v0; forwarding them as `?topic=` would match zero papers.
 */
export const LEGACY_PSEUDO_TOPICS: ReadonlySet<string> = new Set([
  "all",
  "matches",
  "authors",
]);

/**
 * Legacy `type` selector values mapped to v0 `kind` and `top` query filters.
 * `other` (watched non-top venues) has no v0 filter equivalent and is omitted.
 */
export const LEGACY_TYPE_FILTERS: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  arxiv: { kind: "preprint" },
  conference: { kind: "conference", top: "true" },
  journal: { kind: "journal", top: "true" },
};

/** Query keys that activated the legacy script JSON output (`js/json-mode.js`). */
export const LEGACY_JSON_KEYS = [
  "json",
  "category",
  "keywords",
  "author",
] as const;

export interface LegacyPathRedirect {
  readonly status: 301 | 302;
  readonly location: string;
}

export interface LegacyPathOptions {
  /** Canonical HTTPS browser origin (`instance.webUrl`) for host redirects. */
  readonly webUrl?: string;
  /** Retired or staging browser hostnames (`instance.redirectHosts`). */
  readonly redirectHosts?: readonly string[];
  /** Set false to disable legacy path redirects while keeping host rules separate. */
  readonly enabled?: boolean;
}

const MAX_ID_LENGTH = 1000;
const CONTROL_OR_BACKSLASH = /[\u0000-\u001f\u007f\\]/;
const PREFIXED_SCHEME =
  /^(arxiv|doi|openreview|openalex|s2|acl|pmlr|jmlr|pmid|dblp|url):(.*)$/i;
const BARE_ARXIV =
  /^(?:\d{4}\.\d{1,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?$/i;
const BARE_ARXIV_URL =
  /^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/((?:\d{4}\.\d{1,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?)(?:\.pdf)?(?:[?#].*)?$/i;
const BARE_DOI_CANDIDATE = /^(?:https?:\/\/(?:dx\.)?doi\.org\/|10\.\d{4,9}\/)/i;
const LEGACY_PROJECT_PATH = /^\/daily-arxiv-ai-enhanced(?:\/(.*))?$/i;

function hasDotTraversal(value: string): boolean {
  return value.split("/").some((part) => part === "." || part === "..");
}

function stripArxivVersion(value: string): string {
  return value.replace(/v\d+$/i, "");
}

/**
 * Normalise a paper identifier from a legacy `#...&paper=ID` link or API path.
 *
 * Canonicalises DOI casing (`doi:10.1109/TVCG...` -> `doi:10.1109/tvcg...`),
 * strips arXiv `arXiv:` prefixes and `vN` version suffixes, preserves
 * case-sensitive OpenReview forum IDs and `http(s)` `url:` IDs, and returns
 * `null` for empty, control-character, non-HTTP `url:`, or traversal inputs.
 */
export function normalizeLegacyPaperId(
  raw: string | null | undefined,
): string | null {
  if (!raw || CONTROL_OR_BACKSLASH.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ID_LENGTH) return null;

  if (trimmed.startsWith("pap_"))
    return /^pap_[A-Za-z0-9_-]+$/.test(trimmed) ? trimmed : null;

  const prefixed = PREFIXED_SCHEME.exec(trimmed);
  if (prefixed) {
    const scheme = prefixed[1]!.toLowerCase();
    const rest = prefixed[2]!.trim();
    if (!rest) return null;
    if (scheme === "doi") {
      const doi = normalizeDoi(rest);
      return doi ? `doi:${doi}` : null;
    }
    if (scheme === "arxiv") {
      const arxiv = stripArxivVersion(rest);
      return arxiv && !hasDotTraversal(arxiv) ? arxiv : null;
    }
    if (scheme === "url")
      return /^https?:\/\/\S+$/i.test(rest) &&
        URL.canParse(rest) &&
        !hasDotTraversal(rest)
        ? `url:${rest}`
        : null;
    return hasDotTraversal(rest) ? null : `${scheme}:${rest}`;
  }

  if (BARE_DOI_CANDIDATE.test(trimmed)) {
    const doi = normalizeDoi(trimmed);
    return doi ? `doi:${doi}` : null;
  }

  const arxivUrl = BARE_ARXIV_URL.exec(trimmed);
  if (arxivUrl) return stripArxivVersion(arxivUrl[1]!);

  if (BARE_ARXIV.test(trimmed)) return stripArxivVersion(trimmed);

  return hasDotTraversal(trimmed) ? null : trimmed;
}

/**
 * Shift a validated ISO calendar date (`YYYY-MM-DD`) by `days` in UTC.
 */
export function shiftIsoDay(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/**
 * Return the ISO Monday (`YYYY-MM-DD`) of the week containing `day`.
 * Matches `Streams.weekOf` in the legacy site (`Monday = 0 .. Sunday = 6`).
 */
export function mondayOfIsoDay(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  const sinceMonday = (date.getUTCDay() + 6) % 7;
  return shiftIsoDay(day, -sinceMonday);
}

/**
 * Resolve a legacy `topic` hash value against the instance's configured topics.
 *
 * Drops legacy pseudo-topics (`all`, `matches`, `authors`) unconditionally so
 * unauthenticated or zero-topic instances never emit a dead `?topic=all` filter,
 * canonicalises case-insensitive matches when `topics` is non-empty, and drops
 * retired unknown topic slugs safely.
 */
export function resolveLegacyTopic(
  raw: string | null | undefined,
  topics?: readonly string[],
): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || LEGACY_PSEUDO_TOPICS.has(trimmed.toLowerCase())) return null;
  if (!topics?.length) return trimmed;
  if (topics.includes(trimmed)) return trimmed;
  const lower = trimmed.toLowerCase();
  return topics.find((candidate) => candidate.toLowerCase() === lower) ?? null;
}

/**
 * Map a legacy `#...` location hash to its deterministic v0 reader path, or
 * return `null` when the hash is an ordinary in-page anchor (e.g. `#main`).
 */
export function resolveLegacyHash(
  hash: string,
  isPublic: boolean,
  topics?: readonly string[],
): string | null {
  const body = hash.replace(/^#\??/, "");
  if (!body) return null;
  const params = new URLSearchParams(body);
  if (!LEGACY_HASH_KEYS.some((key) => params.has(key))) return null;

  const prefix = isPublic ? "/public" : "/app";
  const paper = normalizeLegacyPaperId(params.get("paper"));

  // 1. Weekly venue stream (`#stream=venues&week=YYYY-MM-DD[&paper=ID]`).
  // Opening any venue paper on the legacy site rewrote the hash to
  // `stream=venues&week=W&paper=ID`; route those directly to the full paper
  // record so the selected paper is preserved, and otherwise open the Days
  // archive from the end of that ISO week.
  if (params.get("stream")?.trim().toLowerCase() === "venues") {
    if (paper) return `${prefix}/papers/${encodeURIComponent(paper)}`;
    const week = daySchema.safeParse(params.get("week"));
    return week.success
      ? `${prefix}/days?before=${shiftIsoDay(mondayOfIsoDay(week.data), 7)}`
      : `${prefix}/days`;
  }

  // 2. Daily arXiv stream (`#day=D`, `#day=D&from=F`, or filter-only hashes).
  const rawDay =
    params.get("day")?.trim() || params.get("from")?.trim() || null;
  const parsedDay = daySchema.safeParse(rawDay);
  const daySegment = parsedDay.success ? `days/${parsedDay.data}` : "today";

  const query = new URLSearchParams();
  const topic = resolveLegacyTopic(params.get("topic"), topics);
  if (topic) query.set("topic", topic);
  if (paper) query.set("paper", paper);

  const venue = params
    .get("venue")
    ?.trim()
    .replace(/^venue:/i, "")
    .trim();
  if (venue) query.set("venue", venue);

  const typeKey = params.get("type")?.trim().toLowerCase() ?? "";
  for (const [key, value] of Object.entries(LEGACY_TYPE_FILTERS[typeKey] ?? {}))
    query.set(key, value);

  const code = params.get("code")?.trim().toLowerCase();
  if (code === "1" || code === "true") query.set("code", "true");

  return `${prefix}/${daySegment}${query.size ? `?${query}` : ""}`;
}

/**
 * Parse legacy script JSON query parameters (`/?json=cs.CV&keywords=a,b&author=x`).
 *
 * Returns `null` when none of the four JSON-mode keys holds a non-empty value
 * (matching `JsonMode.params` in the legacy site, so `/?json=` serves HTML).
 * Extracts the first keyword with at least 3 Unicode code points for `?q=`.
 */
export function parseLegacyJsonQuery(
  input: string | URLSearchParams,
): { readonly keyword?: string } | null {
  const query = typeof input === "string" ? new URLSearchParams(input) : input;
  const splitList = (name: string) =>
    (query.get(name) ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);

  const category =
    query.get("category")?.trim() || query.get("json")?.trim() || "";
  const keywords = splitList("keywords");
  const authors = splitList("author");
  if (!category && !keywords.length && !authors.length) return null;

  const keyword = keywords.find((item) => {
    const codePoints = Array.from(item).length;
    return codePoints >= 3 && item.length <= MAX_ID_LENGTH;
  });
  return keyword ? { keyword } : {};
}

/**
 * Resolve HTTP-level redirects for opt-in retired hostnames and legacy static
 * page paths (`/index.html`, `/statistic.html`, `/daily-arXiv-ai-enhanced/*`).
 *
 * Every internal redirect target is constructed from fixed path constants or
 * origin-verified `URL` resolution so protocol-relative open redirects (`//...`)
 * cannot occur.
 */
export function resolveLegacyPathRedirect(
  url: URL,
  options?: LegacyPathOptions,
): LegacyPathRedirect | null {
  // 1. Opt-in hostname redirect (e.g. retired staging browser host -> webUrl).
  const webOrigin = httpsBrowserOrigin(options?.webUrl);
  const requestHost = url.hostname.toLowerCase();
  if (
    webOrigin &&
    options?.redirectHosts?.some((host) => host.toLowerCase() === requestHost)
  ) {
    const canonical = new URL(webOrigin);
    if (canonical.origin !== url.origin) {
      const safePath = "/" + url.pathname.replace(/^[/\\]+/, "");
      const target = new URL(safePath + url.search, canonical.origin);
      if (target.origin === canonical.origin)
        return { status: 301, location: target.href };
    }
  }

  if (options?.enabled === false) return null;

  // 2. Legacy HTML entry points (including Cloudflare `auto-trailing-slash`).
  const path = url.pathname;
  if (/^\/index(?:\.html|\/)?$/i.test(path))
    return { status: 301, location: `/${url.search}` };

  if (/^\/statistic(?:\.html|\/)?$/i.test(path))
    return { status: 302, location: "/app/trends" };

  // 3. Legacy GitHub Pages project subpath (`/daily-arXiv-ai-enhanced/*`),
  // with safe fallback to `/` for unknown trailing slugs.
  const projectMatch = LEGACY_PROJECT_PATH.exec(path);
  if (projectMatch) {
    const sub = (projectMatch[1] ?? "").replace(/^\/+|\/+$/g, "");
    if (!sub || /^index(?:\.html)?$/i.test(sub))
      return { status: 301, location: `/${url.search}` };
    if (/^statistic(?:\.html)?$/i.test(sub))
      return { status: 302, location: "/app/trends" };
    return { status: 302, location: "/" };
  }

  return null;
}
