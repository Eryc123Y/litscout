import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  createdDatabaseId,
  D1_LIST_PER_PAGE,
  d1ListArgs,
  executeD1,
  findDatabase,
  findDatabaseByName,
  isAuthenticated,
  resolveDatabaseId,
} from "../src/d1-runtime";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

it("validates cf auth whoami JSON including expired/disabled tokenValid=false and plain-text fallback", () => {
  expect(isAuthenticated('{"authenticated":true,"tokenValid":true}')).toBe(
    true,
  );
  expect(isAuthenticated('{"authenticated":true}')).toBe(true);
  expect(isAuthenticated('{"authenticated":true,"tokenValid":false}')).toBe(
    false,
  );
  expect(
    isAuthenticated('{"authenticated":false,"error":"Not logged in"}'),
  ).toBe(false);
  expect(isAuthenticated("")).toBe(false);
  expect(isAuthenticated("   ")).toBe(false);
  expect(isAuthenticated("Authenticated")).toBe(true);
  expect(isAuthenticated("You are not logged in.")).toBe(false);
  expect(isAuthenticated("Not authenticated")).toBe(false);
});

it("parses D1 lists from both unwrapped arrays and result envelopes, matching exact database names", () => {
  const rows = [
    { name: "litscout-db-extra", uuid: "uuid-extra" },
    { name: "litscout-db", uuid: "uuid-exact" },
  ];
  expect(findDatabase(JSON.stringify(rows), "litscout-db")).toBe("uuid-exact");
  expect(findDatabase(JSON.stringify({ result: rows }), "litscout-db")).toBe(
    "uuid-exact",
  );
  expect(findDatabase(JSON.stringify(rows), "missing-db")).toBeUndefined();
});

it("paginates cf d1 list across multiple pages until the exact match is found", async () => {
  const page1 = Array.from({ length: D1_LIST_PER_PAGE }, (_, i) => ({
    name: `sample-db-${i}`,
    uuid: `uuid-${i}`,
  }));
  const page2 = [{ name: "sample-db", uuid: "uuid-target" }];
  const run = vi.fn(async (args: readonly string[]) =>
    args.includes("--page") ? JSON.stringify(page2) : JSON.stringify(page1),
  );
  expect(await findDatabaseByName({ run }, "sample-db")).toBe("uuid-target");
  expect(run.mock.calls).toEqual([
    [d1ListArgs("sample-db")],
    [d1ListArgs("sample-db", 2)],
  ]);
});

it("extracts created database UUIDs cleanly and ignores non-JSON responses", () => {
  expect(
    createdDatabaseId(JSON.stringify({ name: "sample-db", uuid: "uuid-new" })),
  ).toBe("uuid-new");
  expect(
    createdDatabaseId(
      JSON.stringify({ result: { name: "sample-db", uuid: "uuid-env" } }),
    ),
  ).toBe("uuid-env");
  expect(createdDatabaseId("OK")).toBeUndefined();
  expect(createdDatabaseId("{}")).toBeUndefined();
});

it("resolves databaseId from state.json when worker name matches and falls back to d1 list otherwise", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "litscout-d1-state-"));
  dirs.push(dir);
  await writeFile(
    path.join(dir, "state.json"),
    JSON.stringify({
      token: "mgmt",
      name: "sample",
      databaseId: "uuid-from-state",
    }),
    { mode: 0o600 },
  );
  const run = vi.fn(async () =>
    JSON.stringify([{ name: "other-db", uuid: "uuid-from-api" }]),
  );
  expect(await resolveDatabaseId({ dir, run }, "sample-db")).toBe(
    "uuid-from-state",
  );
  expect(run).not.toHaveBeenCalled();

  expect(await resolveDatabaseId({ dir, run }, "other-db")).toBe(
    "uuid-from-api",
  );
  expect(run).toHaveBeenCalledWith(d1ListArgs("other-db"));
});

it("unwraps cf d1 query results with meta.rows_written and rejects success=false", async () => {
  const unwrapped = vi.fn(async () =>
    JSON.stringify([
      { success: true, results: [{ n: 3 }], meta: { rows_written: 7 } },
    ]),
  );
  expect(
    await executeD1({ run: unwrapped }, "uuid-1", "SELECT 3 AS n"),
  ).toEqual([
    { success: true, results: [{ n: 3 }], meta: { rows_written: 7 } },
  ]);
  expect(unwrapped).toHaveBeenCalledWith([
    "d1",
    "query",
    "uuid-1",
    "--sql",
    "SELECT 3 AS n",
  ]);

  const enveloped = vi.fn(async () =>
    JSON.stringify({ result: [{ success: true, results: [{ ok: 1 }] }] }),
  );
  expect(await executeD1({ run: enveloped }, "uuid-1", "SELECT 1")).toEqual([
    { success: true, results: [{ ok: 1 }] },
  ]);

  const failed = vi.fn(async () =>
    JSON.stringify([{ success: false, results: [] }]),
  );
  await expect(executeD1({ run: failed }, "uuid-1", "BAD SQL")).rejects.toThrow(
    "D1 did not execute",
  );
});
