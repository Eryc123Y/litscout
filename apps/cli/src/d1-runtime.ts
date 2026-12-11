import { z } from "zod";
import type { CliDeps } from "./commands";
import { readState } from "./state";

const nonnegative = z.number().int().nonnegative();

const databaseRow = z.object({
  name: z.string(),
  uuid: z.string().regex(/^[a-zA-Z0-9-]+$/),
});

const databasesSchema = z.array(databaseRow);

const d1QueryResultSchema = z
  .array(
    z.object({
      success: z.boolean().optional(),
      results: z.array(z.record(z.string(), z.unknown())),
      meta: z.object({ rows_written: nonnegative.optional() }).optional(),
    }),
  )
  .nonempty();

function unwrapResult(parsed: unknown): unknown {
  if (
    parsed &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    "result" in parsed
  ) {
    return (parsed as { result: unknown }).result;
  }
  return parsed;
}

export const D1_LIST_PER_PAGE = 100;
const D1_LIST_MAX_PAGES = 50;

/** Parse `cf auth whoami --json` (or legacy plain-text output) without exposing identity fields. */
export function isAuthenticated(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = JSON.parse(trimmed) as {
      authenticated?: unknown;
      tokenValid?: unknown;
    };
    if (typeof parsed?.authenticated === "boolean")
      return parsed.authenticated && parsed.tokenValid !== false;
  } catch {
    // Plain-text fallback for non-JSON responses.
  }
  return !/not (?:logged|authenticated)|not currently logged/i.test(trimmed);
}

/** Parse one page of `cf d1 list` output. */
export function parseDatabaseList(raw: string) {
  return databasesSchema.parse(unwrapResult(JSON.parse(raw)));
}

/** Parse `cf d1 list` output and return the UUID for an exact database name. */
export function findDatabase(raw: string, name: string): string | undefined {
  return parseDatabaseList(raw).find((row) => row.name === name)?.uuid;
}

export function d1ListArgs(name: string, page?: number): string[] {
  return [
    "d1",
    "list",
    "--name",
    name,
    "--per-page",
    String(D1_LIST_PER_PAGE),
    ...(page && page > 1 ? ["--page", String(page)] : []),
  ];
}

/** Search `cf d1 list --name` across pages until an exact name match is found or pages end. */
export async function findDatabaseByName(
  deps: Pick<CliDeps, "run">,
  name: string,
  firstPageRaw?: string,
): Promise<string | undefined> {
  const firstRaw = firstPageRaw ?? (await deps.run(d1ListArgs(name)));
  const firstPage = parseDatabaseList(firstRaw);
  const firstMatch = firstPage.find((row) => row.name === name)?.uuid;
  if (firstMatch || firstPage.length < D1_LIST_PER_PAGE) return firstMatch;
  for (let page = 2; page <= D1_LIST_MAX_PAGES; page++) {
    const rows = parseDatabaseList(await deps.run(d1ListArgs(name, page)));
    const match = rows.find((row) => row.name === name)?.uuid;
    if (match) return match;
    if (rows.length < D1_LIST_PER_PAGE) return undefined;
  }
  return undefined;
}

/** Parse `cf d1 create --name <db>` output and extract its UUID if present. */
export function createdDatabaseId(raw: string): string | undefined {
  try {
    const parsed = unwrapResult(JSON.parse(raw));
    const parsedRow = databaseRow.safeParse(parsed);
    if (parsedRow.success) return parsedRow.data.uuid;
  } catch {
    // Ignore non-JSON output and let caller fall back to `cf d1 list`.
  }
  return undefined;
}

/** Resolve a D1 database UUID from saved state first, falling back to paginated `cf d1 list`. */
export async function resolveDatabaseId(
  deps: Pick<CliDeps, "dir" | "run">,
  databaseName: string,
): Promise<string | undefined> {
  const state = await readState(deps.dir).catch(() => null);
  if (state?.databaseId && `${state.name}-db` === databaseName) {
    return state.databaseId;
  }
  return findDatabaseByName(deps, databaseName);
}

export function d1QueryArgs(databaseId: string, sql: string): string[] {
  return ["d1", "query", databaseId, "--sql", sql];
}

export function executeD1(
  deps: Pick<CliDeps, "run">,
  databaseId: string,
  sql: string,
) {
  return deps.run(d1QueryArgs(databaseId, sql)).then((raw) => {
    const results = d1QueryResultSchema.parse(unwrapResult(JSON.parse(raw)));
    if (results.some((result) => result.success === false))
      throw new Error("D1 did not execute the command");
    return results;
  });
}
