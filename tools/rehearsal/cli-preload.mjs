// Loaded only by the rehearsal's built CLI and its cf child process.
import assert from "node:assert/strict";

assert.equal(process.env.NODE_ENV, "test");

function loopbackOrigin(value) {
  const url = new URL(value);
  assert.equal(url.hostname, "127.0.0.1", "Rehearsal requires a loopback host");
  assert.ok(["http:", "https:"].includes(url.protocol));
  assert.ok(
    url.port && value === url.origin,
    "Expected an explicit local origin",
  );
  return url.origin;
}

const worker = loopbackOrigin(process.env.LITSCOUT_REHEARSAL_WORKER);
const fixtures = loopbackOrigin(process.env.LITSCOUT_REHEARSAL_SOURCES);
const routes = new Map([
  ["https://arxiv.org", /^\/list\/cs\.CV\/(new|recent)$/],
  ["https://www.jmlr.org", /^\/jmlr\.xml$/],
  ["https://huggingface.co", /^\/api\/daily_papers$/],
]);
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin === worker) {
    return realFetch(input, { ...init, redirect: "error" });
  }
  if (
    routes.get(url.origin)?.test(url.pathname) &&
    !(input instanceof Request)
  ) {
    return realFetch(new URL(url.pathname + url.search, fixtures), {
      ...init,
      redirect: "error",
    });
  }
  // Some source readers catch fetch errors and downgrade them to warnings.
  process.stderr.write(
    `Unexpected rehearsal request: ${url.origin}${url.pathname}\n`,
  );
  throw new Error("Rehearsal permits only Worker and fixture requests");
};

const instant = Date.parse(process.env.LITSCOUT_REHEARSAL_NOW);
assert.ok(Number.isFinite(instant), "Expected a rehearsal clock");
globalThis.Date = new Proxy(Date, {
  apply: (DateClass) => new DateClass(instant).toString(),
  construct: (DateClass, args, target) =>
    Reflect.construct(DateClass, args.length ? args : [instant], target),
  get: (DateClass, name, receiver) =>
    name === "now" ? () => instant : Reflect.get(DateClass, name, receiver),
});

if (/\/cf\/bin\/cf$/.test(process.argv[1] ?? "")) {
  const [command, subcommand, ...rest] = process.argv.slice(2);
  let result;
  if (command === "--version") result = "1.1.0";
  else if (command === "auth" && subcommand === "whoami")
    result = '{"authenticated":true}';
  else if (command === "d1" && subcommand === "list") {
    const nameIndex = rest.indexOf("--name");
    const dbName = nameIndex >= 0 ? rest[nameIndex + 1] : "litscout-db";
    result = JSON.stringify([
      { name: dbName, uuid: "00000000-0000-4000-8000-000000000001" },
    ]);
  } else if (command === "d1" && subcommand === "get")
    result = '{"uuid":"00000000-0000-4000-8000-000000000001","file_size":0}';
  else if (command === "d1" && subcommand === "insights")
    result =
      '[{"database_id":"00000000-0000-4000-8000-000000000001","rows_read":0,"rows_written":0}]';
  else if (command === "d1" && subcommand === "query")
    result = '[{"results":[]}]';
  else throw new Error("Unexpected cf command in offline rehearsal");
  process.stdout.write(result + "\n", () => process.exit(0));
  // Keep the real entry point from running while stdout drains.
  await new Promise(() => {});
}
