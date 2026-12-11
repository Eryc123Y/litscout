import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  compatibilityDate,
  compatibilityFlags,
  workerConfigPath,
  writeBuildOutput,
} from "../src/build-output";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

it("writes a Build Output Spec v1 tree with private permissions, all bindings, and zero secrets", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "litscout-build-output-"));
  dirs.push(dir);
  const srcDir = path.join(dir, "src");
  const webDir = path.join(srcDir, "web");
  await mkdir(webDir, { recursive: true });
  const bundlePath = path.join(srcDir, "worker.js");
  await writeFile(bundlePath, "export default { fetch() {} };\n");
  await writeFile(path.join(webDir, "index.html"), "<h1>LitScout</h1>\n");

  const outDir = path.join(dir, "deploy-state");
  await mkdir(outDir, { recursive: true, mode: 0o700 });
  await writeBuildOutput({
    dir: outDir,
    bundlePath,
    assetsDir: webDir,
    name: "sample-worker",
    publicUrl: "https://sample.example",
    namespaceId: "ns-oauth-123",
    database: { name: "sample-worker-db", id: "db-uuid-456" },
    crons: ["0 2 * * *"],
    vars: {
      PUBLIC_FEED: "false",
      MCP_RESEARCH_TOOLS: "true",
    },
  });

  const cfDir = path.join(outDir, ".cloudflare");
  const rootConfigFile = path.join(cfDir, "output", "v1", "config.json");
  const workerConfigFile = workerConfigPath(outDir);
  const copiedBundle = path.join(
    cfDir,
    "output",
    "v1",
    "workers",
    "default",
    "bundle",
    "worker.js",
  );
  const copiedAsset = path.join(
    cfDir,
    "output",
    "v1",
    "workers",
    "default",
    "assets",
    "index.html",
  );

  expect((await stat(cfDir)).mode & 0o777).toBe(0o700);
  expect((await stat(rootConfigFile)).mode & 0o777).toBe(0o600);
  expect((await stat(workerConfigFile)).mode & 0o777).toBe(0o600);
  expect((await stat(copiedBundle)).mode & 0o777).toBe(0o600);
  expect(await readFile(copiedBundle, "utf8")).toContain("export default");
  expect(await readFile(copiedAsset, "utf8")).toContain("<h1>LitScout</h1>");

  const rootConfig = JSON.parse(await readFile(rootConfigFile, "utf8"));
  expect(rootConfig).toEqual({ buildContext: { isPreview: false } });

  const workerRaw = await readFile(workerConfigFile, "utf8");
  const workerConfig = JSON.parse(workerRaw);
  expect(workerConfig).toMatchObject({
    name: "sample-worker",
    compatibilityDate,
    compatibilityFlags,
    assets: { runWorkerFirst: true },
    triggers: [{ type: "scheduled", schedule: "0 2 * * *" }],
    env: {
      PUBLIC_URL: { type: "text", value: "https://sample.example" },
      PUBLIC_FEED: { type: "text", value: "false" },
      MCP_RESEARCH_TOOLS: { type: "text", value: "true" },
      DB: { type: "d1", name: "sample-worker-db", id: "db-uuid-456" },
      OAUTH_KV: { type: "kv", id: "ns-oauth-123" },
      SOURCE_LIMITER: {
        type: "durable-object",
        worker: "sample-worker",
        exportName: "SourceLimiter",
      },
      PAIRING_STORE: {
        type: "durable-object",
        worker: "sample-worker",
        exportName: "PairingStore",
      },
      ASSETS: { type: "assets" },
    },
    exports: {
      SourceLimiter: { type: "durable-object", storage: "sqlite" },
      PairingStore: { type: "durable-object", storage: "sqlite" },
    },
    manifest: {
      type: "complete",
      mainModule: "worker.js",
      modules: { "worker.js": { type: "esm" } },
    },
  });
  for (const secretName of [
    "MGMT_TOKEN",
    "CONSENT_SECRET",
    "S2_API_KEY",
    "OPENALEX_API_KEY",
    "CORE_API_KEY",
  ]) {
    expect(workerRaw).not.toContain(secretName);
  }
});

it("omits optional DB, ASSETS, and trigger sections for minimal MCP-only builds", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "litscout-build-minimal-"));
  dirs.push(dir);
  await writeBuildOutput({
    dir,
    bundlePath: path.join(dir, "missing-worker.js"),
    name: "minimal",
    publicUrl: "https://minimal.example",
    namespaceId: "ns-only",
  });
  const workerConfig = JSON.parse(
    await readFile(workerConfigPath(dir), "utf8"),
  );
  expect(workerConfig.env).not.toHaveProperty("DB");
  expect(workerConfig.env).not.toHaveProperty("ASSETS");
  expect(workerConfig).not.toHaveProperty("assets");
  expect(workerConfig).not.toHaveProperty("triggers");
  expect(workerConfig.env.OAUTH_KV).toEqual({ type: "kv", id: "ns-only" });
});
