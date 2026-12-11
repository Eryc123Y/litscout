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

/** Parse `cf auth whoami --json` (or legacy plain-text output) without exposing identity fields. */
export function isAuthenticated(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = JSON.parse(trimmed) as { authenticated?: unknown };
    if (typeof parsed?.authenticated === "boolean") return parsed.authenticated;
  } catch {
    // Plain-text fallback for non-JSON responses.
  }
  return !/not (?:logged|authenticated)|not currently logged/i.test(trimmed);
}

/** Parse `cf d1 list` output and return the UUID for an exact database name. */
export function findDatabase(raw: string, name: string): string | undefined {
  return databasesSchema
    .parse(unwrapResult(JSON.parse(raw)))
    .find((row) => row.name === name)?.uuid;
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

/** Resolve a D1 database UUID from saved state first, falling back to `cf d1 list`. */
export async function resolveDatabaseId(
  deps: Pick<CliDeps, "dir" | "run">,
  databaseName: string,
): Promise<string | undefined> {
  const state = await readState(deps.dir).catch(() => null);
  if (state?.databaseId && `${state.name}-db` === databaseName) {
    return state.databaseId;
  }
  const raw = await deps.run(["d1", "list", "--name", databaseName]);
  return findDatabase(raw, databaseName);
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
