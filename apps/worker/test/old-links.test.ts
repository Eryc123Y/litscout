import { afterAll, beforeAll, expect, it } from "vitest";
import { databaseHarness } from "@litscout/db/test/harness";
import { app } from "../src/app";
import { workerEnv } from "./helpers/worker-env";

// The old LitScout Daily site's page addresses (H0). Its hash links are
// mapped in the web app (apps/web/src/model.ts legacyRoute); these are the
// paths and query strings the Worker sees.
let close: () => Promise<void>;
let env: ReturnType<typeof workerEnv>["env"];
beforeAll(async () => {
  const h = await databaseHarness("d1");
  close = h.close;
  const db = h.db.$client as unknown as D1Database;
  env = { ...workerEnv().env, DB: db, LOCAL_DEV: "true", PUBLIC_FEED: "true" };
  await db
    .prepare(
      "INSERT INTO feed_days(day,status) VALUES ('2026-11-20','final'), ('2026-11-23','digested'), ('2026-11-24','pending')",
    )
    .run();
});
afterAll(() => close());
const location = async (
  path: string,
  customEnv = env,
  host = "https://reader.example",
) => {
  const response = await app.request(
    `${host}${path}`,
    { redirect: "manual" },
    customEnv,
  );
  return { status: response.status, to: response.headers.get("location") };
};

it("sends the old index page and auto-trailing-slash variants to the reader, keeping queries", async () => {
  expect(await location("/index.html")).toEqual({ status: 301, to: "/" });
  expect(await location("/index")).toEqual({ status: 301, to: "/" });
  expect(await location("/index/")).toEqual({ status: 301, to: "/" });
  expect(await location("/index.html?x=1")).toEqual({
    status: 301,
    to: "/?x=1",
  });
  expect(await location("/index.html?json=cs.CV&keywords=stereo")).toEqual({
    status: 301,
    to: "/?json=cs.CV&keywords=stereo",
  });
  const head = await app.request(
    "https://reader.example/index.html?x=1",
    { method: "HEAD", redirect: "manual" },
    env,
  );
  expect(head.status).toBe(301);
  expect(head.headers.get("location")).toBe("/?x=1");
});

it("sends the old keyword statistics page and slash variants to Trends", async () => {
  // 302: the target may change once Trends has a public page.
  for (const path of ["/statistic.html", "/statistic", "/statistic/"])
    expect(await location(path), path).toEqual({
      status: 302,
      to: "/app/trends",
    });
});

it("maps the legacy GitHub Pages project subpath with safe fallback for unknown slugs", async () => {
  expect(await location("/daily-arXiv-ai-enhanced")).toEqual({
    status: 301,
    to: "/",
  });
  expect(await location("/daily-arXiv-ai-enhanced/?json=cs.CV")).toEqual({
    status: 301,
    to: "/?json=cs.CV",
  });
  expect(await location("/daily-arxiv-ai-enhanced/index.html?x=1")).toEqual({
    status: 301,
    to: "/?x=1",
  });
  expect(await location("/daily-arXiv-ai-enhanced/statistic.html")).toEqual({
    status: 302,
    to: "/app/trends",
  });
  expect(await location("/daily-arXiv-ai-enhanced/unknown-page")).toEqual({
    status: 302,
    to: "/",
  });
});

it("sends the old JSON mode for scripts to the newest public day's JSON", async () => {
  // The newest day with papers, not a pending one; the first keyword of
  // three or more characters becomes the search.
  expect(await location("/?json=cs.CV&keywords=st,stereo,depth")).toEqual({
    status: 302,
    to: "/api/v1/public/days/2026-11-23?q=stereo",
  });
  for (const query of ["category=cs.LG", "author=Ada", "json=all"])
    expect(await location(`/?${query}`)).toEqual({
      status: 302,
      to: "/api/v1/public/days/2026-11-23",
    });
  // Empty DB binding falls back cleanly to the public day index.
  expect(await location("/?json=cs.CV", { ...env, DB: undefined })).toEqual({
    status: 302,
    to: "/api/v1/public/days",
  });
  const json = await app.request(
    "/api/v1/public/days/2026-11-23?q=stereo",
    {},
    env,
  );
  expect(json.status).toBe(200);
  expect(await json.json()).toMatchObject({ success: true });
});

it("serves the reader instead of the JSON mode when the feed is private or query values are empty", async () => {
  for (const [path, customEnv] of [
    ["/?json=cs.CV", { ...env, PUBLIC_FEED: "false" }],
    ["/?json=", env],
    ["/?keywords=%20,%20", env],
    ["/?json=cs.CV", { ...env, LEGACY_REDIRECTS: "false" }],
  ] as const) {
    const response = await app.request(path, { redirect: "manual" }, customEnv);
    expect(response.status, path).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
  }
  expect(
    (
      await app.request(
        "/index.html",
        { redirect: "manual" },
        { ...env, LEGACY_REDIRECTS: "false" },
      )
    ).status,
  ).toBe(404);
  // Standalone LEGACY_REDIRECTS="false" also propagates to /api/v1/instance.
  const disabledInstance = await app.request(
    "/api/v1/instance",
    {},
    { ...env, LEGACY_REDIRECTS: "false" },
  );
  expect(await disabledInstance.json()).toMatchObject({
    success: true,
    data: { legacyRedirects: false },
  });
});

it("redirects opt-in retired browser hostnames before private auth without touching /health or /api/v1", async () => {
  const hostEnv = {
    ...env,
    LOCAL_DEV: undefined,
    WEB_URL: "https://reader.example",
    REDIRECT_HOSTS: "old-reader.example, preview.reader.example",
  };
  expect(
    await location(
      "/app/days/2026-11-23?topic=Vision",
      hostEnv,
      "https://old-reader.example",
    ),
  ).toEqual({
    status: 301,
    to: "https://reader.example/app/days/2026-11-23?topic=Vision",
  });
  expect(
    await location(
      "/index.html?x=1",
      hostEnv,
      "https://preview.reader.example",
    ),
  ).toEqual({
    status: 301,
    to: "https://reader.example/index.html?x=1",
  });
  // Health and API endpoints on any host are never redirected.
  expect(
    (
      await app.request(
        "https://old-reader.example/health",
        { redirect: "manual" },
        hostEnv,
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await app.request(
        "https://old-reader.example/api/v1/public/days",
        { redirect: "manual" },
        hostEnv,
      )
    ).status,
  ).toBe(200);
  // Non-GET/HEAD requests pass through to route auth/handlers without redirect.
  expect(
    (
      await app.request(
        "https://old-reader.example/app/today",
        { method: "POST", redirect: "manual" },
        hostEnv,
      )
    ).status,
  ).not.toBe(301);
});

it("serves SPA index for dot-containing /public/papers/:id paths while keeping static /public/* files", async () => {
  const seen: string[] = [];
  const assetsEnv = {
    ...env,
    ASSETS: {
      fetch: async (req: Request) => {
        seen.push(new URL(req.url).pathname);
        return new Response("<!doctype html><title>SPA</title>", {
          headers: { "content-type": "text/html;charset=utf-8" },
        });
      },
    } as unknown as Fetcher,
  };
  await app.request(
    "https://reader.example/public/papers/2611.00001",
    {},
    assetsEnv,
  );
  await app.request(
    "https://reader.example/public/papers/doi%3A10.1109%2Ftvcg.2026.3747406",
    {},
    assetsEnv,
  );
  await app.request("https://reader.example/public/feed.json", {}, assetsEnv);
  expect(seen).toEqual(["/", "/", "/public/feed.json"]);
});

it("serves the reader for a plain root, with or without other queries", async () => {
  for (const path of ["/", "/?utm=x"]) {
    const response = await app.request(path, { redirect: "manual" }, env);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
  }
});
