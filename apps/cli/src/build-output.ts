import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { WriteWorkerConfigOptions } from "@cloudflare/build-output-utils";

type WorkerConfig = WriteWorkerConfigOptions["config"];

/** Must match `apps/worker/cloudflare.config.template.ts` and `apps/server/src/config.ts`. */
export const compatibilityDate = "2026-10-01";
export const compatibilityFlags = [
  "nodejs_compat",
  "global_fetch_strictly_public",
];

export interface WorkerDatabaseBinding {
  readonly name: string;
  readonly id: string;
}

export interface BuildOutputInput {
  readonly dir: string;
  readonly bundlePath: string;
  readonly name: string;
  readonly publicUrl: string;
  readonly namespaceId?: string;
  readonly vars?: Readonly<Record<string, string>>;
  readonly database?: WorkerDatabaseBinding;
  readonly assetsDir?: string;
  readonly crons?: readonly string[];
}

export function workerConfigPath(dir: string): string {
  return path.join(
    dir,
    ".cloudflare",
    "output",
    "v1",
    "workers",
    "default",
    "worker.config.json",
  );
}

/**
 * Write a Cloudflare Build Output Specification v1 tree under `dir/.cloudflare/output/v1`
 * so `cf deploy --prebuilt` can deploy without Wrangler or local `node_modules`.
 * Secrets are never written here; they are uploaded via `--secrets-file`.
 */
export async function writeBuildOutput(input: BuildOutputInput): Promise<void> {
  const {
    cleanBuildOutputDir,
    getRootConfigPath,
    getWorkerBundleDir,
    getWorkerConfigPath,
    writeAssets,
    writeRootConfig,
    writeWorkerConfig,
  } = await import("@cloudflare/build-output-utils");
  await cleanBuildOutputDir(input.dir);
  const cfDir = path.join(input.dir, ".cloudflare");
  await mkdir(cfDir, { recursive: true, mode: 0o700 });
  await chmod(cfDir, 0o700);
  const bundleDir = getWorkerBundleDir(input.dir);
  await mkdir(bundleDir, { recursive: true, mode: 0o700 });
  if (existsSync(input.bundlePath)) {
    const target = path.join(bundleDir, "worker.js");
    await copyFile(input.bundlePath, target);
    await chmod(target, 0o600);
  }
  if (input.assetsDir && existsSync(input.assetsDir)) {
    await writeAssets({ root: input.dir, sourceDirectory: input.assetsDir });
  }
  const env: NonNullable<WorkerConfig["env"]> = {};
  for (const [key, value] of Object.entries({
    ...input.vars,
    PUBLIC_URL: input.publicUrl,
  })) {
    env[key] = { type: "text", value };
  }
  if (input.database) {
    env.DB = {
      type: "d1",
      name: input.database.name,
      id: input.database.id,
    };
  }
  if (input.namespaceId) {
    env.OAUTH_KV = { type: "kv", id: input.namespaceId };
  }
  env.SOURCE_LIMITER = {
    type: "durable-object",
    worker: input.name,
    exportName: "SourceLimiter",
  };
  env.PAIRING_STORE = {
    type: "durable-object",
    worker: input.name,
    exportName: "PairingStore",
  };
  if (input.assetsDir) {
    env.ASSETS = { type: "assets" };
  }
  const config: WorkerConfig = {
    name: input.name,
    compatibilityDate,
    compatibilityFlags: [...compatibilityFlags],
    ...(input.assetsDir ? { assets: { runWorkerFirst: true } } : {}),
    ...(input.crons?.length
      ? {
          triggers: input.crons.map((schedule) => ({
            type: "scheduled" as const,
            schedule,
          })),
        }
      : {}),
    env,
    exports: {
      SourceLimiter: { type: "durable-object", storage: "sqlite" },
      PairingStore: { type: "durable-object", storage: "sqlite" },
    },
  };
  await writeRootConfig({
    root: input.dir,
    buildContext: { mode: undefined, isPreview: false },
  });
  await writeWorkerConfig({
    root: input.dir,
    config,
    manifest: {
      type: "complete",
      mainModule: "worker.js",
      modules: { "worker.js": { type: "esm" } },
    },
  });
  await chmod(getRootConfigPath(input.dir), 0o600);
  await chmod(getWorkerConfigPath(input.dir), 0o600);
}
