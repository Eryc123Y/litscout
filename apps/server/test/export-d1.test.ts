import { execFile } from "node:child_process";
import { createServer } from "node:http";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";

const exec = promisify(execFile);
const script = path.resolve("apps/server/scripts/export-d1.sh");

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

/** Build a stub `cf` binary backed by a local Python SQLite file and multi-page D1/KV fixtures. */
async function createStubCf(root: string) {
  const binDir = path.join(root, "bin");
  await mkdir(binDir, { recursive: true });
  const cfPath = path.join(binDir, "cf");
  const dbPath = path.join(root, "fixture.sqlite");
  const logPath = path.join(root, "cf-calls.log");

  await exec("python3", [
    "-I",
    "-c",
    `
import sqlite3, sys
con = sqlite3.connect(sys.argv[1])
con.executescript("""
CREATE TABLE items(
  id INTEGER PRIMARY KEY,
  title TEXT,
  note TEXT,
  upper_title TEXT GENERATED ALWAYS AS (upper(title)) VIRTUAL
);
CREATE TABLE kv_meta(
  k TEXT PRIMARY KEY,
  v TEXT
) WITHOUT ROWID;
CREATE VIRTUAL TABLE items_fts USING fts5(title, content='items', content_rowid='id');
INSERT INTO items(id, title, note) VALUES (1, 'O''Brien', NULL);
INSERT INTO items(id, title, note) VALUES (2, 'Second', 'plain');
INSERT INTO kv_meta(k, v) VALUES ('a', '1'), ('b', '2');
""")
con.commit()
con.close()
`,
    dbPath,
  ]);

  const stub = `#!/usr/bin/env python3
import json, os, sqlite3, sys

args = sys.argv[1:]
with open(${JSON.stringify(logPath)}, "a", encoding="utf-8") as fh:
    fh.write(json.dumps(args) + "\\n")

if args[:2] == ["d1", "list"]:
    page = int(args[args.index("--page") + 1]) if "--page" in args else 1
    if page == 1:
        rows = [{"name": f"target-db-{i}", "uuid": f"uuid-{i}"} for i in range(100)]
    else:
        rows = [{"name": "target-db", "uuid": "uuid-target"}]
    print(json.dumps(rows))
    sys.exit(0)

if args[:2] == ["d1", "query"]:
    db_id = args[2]
    expected_db = os.environ.get("STUB_EXPECTED_DB_ID")
    if expected_db and db_id != expected_db:
        sys.stderr.write(f"unexpected db_id: {db_id} != {expected_db}\\n")
        sys.exit(2)
    sql = args[args.index("--sql") + 1]
    con = sqlite3.connect(${JSON.stringify(dbPath)})
    con.row_factory = sqlite3.Row
    results = []
    for stmt in [s.strip() for s in sql.split(";") if s.strip()]:
        cur = con.execute(stmt)
        rows = [dict(r) for r in cur.fetchall()]
        results.append({"success": True, "results": rows})
    con.close()
    print(json.dumps(results))
    sys.exit(0)

if args[:3] == ["kv", "keys", "list"]:
    cursor = args[args.index("--cursor") + 1] if "--cursor" in args else ""
    if not cursor:
        print(json.dumps([
            {"name": "k1", "expiration": 1900000000},
            {"name": "k2", "metadata": {"role": "oauth"}},
        ]))
        sys.stderr.write('result_info: {"count":2,"cursor":"page-2"}\\n')
    else:
        print(json.dumps([{"name": "k3"}]))
        sys.stderr.write('result_info: {"count":1}\\n')
    sys.exit(0)

if args[:3] == ["kv", "keys", "get"]:
    key = args[3]
    sys.stdout.write(f"value-of-{key}")
    sys.exit(0)

sys.stderr.write(f"unexpected cf args: {args}\\n")
sys.exit(1)
`;
  await writeFile(cfPath, stub, { mode: 0o755 });
  await chmod(cfPath, 0o755);
  return { cfPath, logPath };
}

it("respects explicit LITSCOUT_D1 over a mismatched state.json, paginates D1 list and KV keys, and exports plain tables via cf d1 query", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "litscout-export-d1-"));
  dirs.push(root);
  const { cfPath } = await createStubCf(root);
  const stateFile = path.join(root, "state.json");
  await writeFile(
    stateFile,
    JSON.stringify({
      name: "other",
      databaseId: "uuid-other-wrong",
      namespaceId: "kv-other-wrong",
      token: "mgmt",
    }),
    { mode: 0o600 },
  );
  const outDir = path.join(root, "out");
  const { stdout } = await exec("bash", [script, outDir], {
    env: {
      PATH: process.env.PATH ?? "",
      CF: cfPath,
      LITSCOUT_STATE: stateFile,
      LITSCOUT_D1: "target-db",
      LITSCOUT_KV_ID: "kv-explicit",
      STUB_EXPECTED_DB_ID: "uuid-target",
    },
  });
  expect(stdout).toContain("tables=2");
  expect(stdout).toContain("rows=4");
  expect(stdout).toContain("kv=3");

  const tables = (await readFile(path.join(outDir, "tables.txt"), "utf8"))
    .trim()
    .split("\n");
  expect(tables).toEqual(["items", "kv_meta"]);

  const dataSql = await readFile(path.join(outDir, "data.sql"), "utf8");
  expect(dataSql).toContain(
    `INSERT INTO "items" ("id","title","note") VALUES (1,'O''Brien',NULL);`,
  );
  expect(dataSql).toContain(
    `INSERT INTO "kv_meta" ("k","v") VALUES ('a','1');`,
  );
  expect(dataSql).not.toContain("upper_title");

  const kv = JSON.parse(await readFile(path.join(outDir, "kv.json"), "utf8"));
  expect(kv).toEqual([
    { name: "k1", value: "value-of-k1", expiration: 1900000000 },
    { name: "k2", value: "value-of-k2", metadata: { role: "oauth" } },
    { name: "k3", value: "value-of-k3" },
  ]);
});

it("falls back to state.json when neither LITSCOUT_D1 nor LITSCOUT_D1_ID is specified, and supports the /export REST API fast path", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "litscout-export-api-"));
  dirs.push(root);
  const { cfPath } = await createStubCf(root);
  const stateFile = path.join(root, "state.json");
  await writeFile(
    stateFile,
    JSON.stringify({
      name: "sample",
      databaseId: "uuid-from-state",
      namespaceId: "kv-from-state",
      token: "mgmt",
    }),
    { mode: 0o600 },
  );

  let polls = 0;
  const server = createServer((req, res) => {
    if (req.url === "/download.sql") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("INSERT INTO \"items\" VALUES (1,'ApiRow',NULL);\n");
      return;
    }
    if (
      req.method === "POST" &&
      req.url ===
        "/client/v4/accounts/acct-1/d1/database/uuid-from-state/export"
    ) {
      polls += 1;
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          result: {
            status: "complete",
            result: { signed_url: `http://127.0.0.1:${port}/download.sql` },
          },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const outDir = path.join(root, "out");
    const { stdout } = await exec("bash", [script, outDir], {
      env: {
        PATH: process.env.PATH ?? "",
        CF: cfPath,
        LITSCOUT_STATE: stateFile,
        STUB_EXPECTED_DB_ID: "uuid-from-state",
        CLOUDFLARE_API_BASE: `http://127.0.0.1:${port}`,
        CLOUDFLARE_ACCOUNT_ID: "acct-1",
        CLOUDFLARE_API_TOKEN: "synthetic-token",
      },
    });
    expect(polls).toBe(1);
    expect(stdout).toContain("rows=1");
    expect(await readFile(path.join(outDir, "data.sql"), "utf8")).toContain(
      "ApiRow",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("prefers explicit LITSCOUT_D1_ID over state.json and refuses mismatched state.json KV fallback", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "litscout-export-id-"));
  dirs.push(root);
  const { cfPath, logPath } = await createStubCf(root);
  const stateFile = path.join(root, "state.json");
  await writeFile(
    stateFile,
    JSON.stringify({
      name: "other",
      databaseId: "uuid-other-wrong",
      namespaceId: "kv-other-wrong",
      token: "mgmt",
    }),
    { mode: 0o600 },
  );
  const outDir = path.join(root, "out");
  const { stdout } = await exec("bash", [script, outDir], {
    env: {
      PATH: process.env.PATH ?? "",
      CF: cfPath,
      LITSCOUT_STATE: stateFile,
      LITSCOUT_D1_ID: "uuid-explicit",
      LITSCOUT_KV_ID: "kv-explicit",
      STUB_EXPECTED_DB_ID: "uuid-explicit",
    },
  });
  expect(stdout).toContain("rows=4");
  const calls = await readFile(logPath, "utf8");
  expect(calls).not.toContain('["d1", "list"');
  expect(calls).toContain("uuid-explicit");
  expect(calls).not.toContain("uuid-other-wrong");
  expect(calls).not.toContain("kv-other-wrong");
});
