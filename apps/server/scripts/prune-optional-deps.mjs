/**
 * Optional post-install pruner for self-hosted LitScout server releases.
 *
 * Removes ONLY the two verified unused optional/lazy native dependency trees
 * after `npm install --omit=dev`:
 *   1. `@napi-rs/canvas` and `@napi-rs/canvas-*` (optional dependency of
 *      `pdfjs-dist`, loaded lazily for canvas image rendering; LitScout only
 *      extracts text from PDFs).
 *   2. `sharp`, `@img/sharp-*`, and `@img/colour` (lazy dependency of
 *      `miniflare` for the Cloudflare `IMAGES` binding, which LitScout never
 *      configures).
 *
 * Why this exists instead of `npm install --omit=optional`:
 * `workerd` installs its required platform binary (`@cloudflare/workerd-*`)
 * via `optionalDependencies`. Passing `--omit=optional` breaks the server;
 * pruning only the two unused trees safely reclaims ~45-63 MB per release
 * while leaving `workerd` untouched.
 *
 * Usage:
 *   node scripts/prune-optional-deps.mjs [RELEASE_DIR] [--dry-run] [--json]
 */
import { lstatSync, readdirSync, rmSync, rmdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const UNUSED_ROOT_DIRS = new Set(["sharp"]);
const UNUSED_SCOPED_MATCHERS = new Map([
  ["@napi-rs", (name) => name === "canvas" || name.startsWith("canvas-")],
  ["@img", (name) => name === "colour" || name.startsWith("sharp-")],
]);

/** Recursively sum file bytes without following symlinks. */
function treeBytes(targetPath) {
  const stat = lstatSync(targetPath);
  if (stat.isSymbolicLink()) return 0;
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const entry of readdirSync(targetPath)) {
    total += treeBytes(path.join(targetPath, entry));
  }
  return total;
}

function listRemovableTargets(nodeModulesDir) {
  const targets = [];
  let rootStat;
  try {
    rootStat = lstatSync(nodeModulesDir);
  } catch (error) {
    if (error && error.code === "ENOENT") return targets;
    throw error;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return targets;

  const entries = readdirSync(nodeModulesDir);

  for (const name of entries.sort()) {
    const fullPath = path.join(nodeModulesDir, name);
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink()) continue;

    if (UNUSED_ROOT_DIRS.has(name)) {
      targets.push({ pkg: name, fullPath, scopeDir: null });
      continue;
    }

    const matcher = UNUSED_SCOPED_MATCHERS.get(name);
    if (!matcher || !stat.isDirectory()) continue;

    for (const child of readdirSync(fullPath).sort()) {
      if (!matcher(child)) continue;
      const childPath = path.join(fullPath, child);
      if (lstatSync(childPath).isSymbolicLink()) continue;
      targets.push({
        pkg: `${name}/${child}`,
        fullPath: childPath,
        scopeDir: fullPath,
      });
    }
  }
  return targets;
}

/**
 * Inspect or remove unused optional native packages from `releaseDir/node_modules`.
 * Never touches `workerd` or `@cloudflare/workerd-*`.
 */
export function pruneOptionalDeps(releaseDir, { dryRun = false } = {}) {
  const resolvedDir = path.resolve(releaseDir);
  const nodeModulesDir = path.join(resolvedDir, "node_modules");
  const targets = listRemovableTargets(nodeModulesDir);
  const removed = [];
  const scopeDirs = new Set();
  let reclaimedBytes = 0;

  for (const target of targets) {
    const bytes = treeBytes(target.fullPath);
    reclaimedBytes += bytes;
    removed.push({ package: target.pkg, bytes });
    if (!dryRun) {
      rmSync(target.fullPath, { recursive: true, force: true });
      if (target.scopeDir) scopeDirs.add(target.scopeDir);
    }
  }

  if (!dryRun) {
    for (const scopeDir of scopeDirs) {
      try {
        if (readdirSync(scopeDir).length === 0) rmdirSync(scopeDir);
      } catch {
        // Leave non-empty or already removed scope directories alone.
      }
    }
  }

  return {
    releaseDir: resolvedDir,
    dryRun,
    removed,
    reclaimedBytes,
  };
}

function parseArgs(argv) {
  let releaseDir = ".";
  let dryRun = false;
  let json = false;
  let sawDir = false;
  for (const arg of argv) {
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--json") json = true;
    else if (arg.startsWith("-"))
      throw new Error(
        `Unknown option ${arg}. Usage: node scripts/prune-optional-deps.mjs [RELEASE_DIR] [--dry-run] [--json]`,
      );
    else if (!sawDir) {
      releaseDir = arg;
      sawDir = true;
    } else {
      throw new Error(
        "Unexpected positional argument. Usage: node scripts/prune-optional-deps.mjs [RELEASE_DIR] [--dry-run] [--json]",
      );
    }
  }
  return { releaseDir, dryRun, json };
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const { releaseDir, dryRun, json } = parseArgs(process.argv.slice(2));
  const result = pruneOptionalDeps(releaseDir, { dryRun });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const mb = (result.reclaimedBytes / (1024 * 1024)).toFixed(1);
    const verb = dryRun ? "Would prune" : "Pruned";
    console.log(
      `${verb} ${result.removed.length} unused optional packages (${mb} MB) in ${result.releaseDir}`,
    );
  }
}
