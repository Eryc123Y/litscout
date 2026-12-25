/**
 * Pack the built CLI and self-hosted server for another machine:
 * `apps/cli/dist` plus a `package.json` that pins the runtime packages to the
 * exact versions installed in the build workspace.
 *
 * Usage (after `pnpm build`):
 *   node apps/server/scripts/bundle.mjs OUT_DIR
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Runtime packages imported by `apps/cli/dist/index.js` on a self-hosted server. */
export const CLI_PACKAGES = [
  "cheerio",
  "csv-parse",
  "fast-xml-parser",
  "jiti",
  "pdfjs-dist",
  "ulid",
  "zod",
];

/** Packages only needed for Cloudflare deploys (never used on an own server). */
export const CLOUDFLARE_ONLY_PACKAGES = new Set([
  "@cloudflare/build-output-utils",
]);

const BUILTIN_NAMES = new Set([
  ...builtinModules,
  ...builtinModules.map((name) => name.replace(/^node:/, "")),
]);

const VALID_NPM_SPEC =
  /^(?:@[a-z0-9._-]+\/[a-z0-9._-]+|[a-z0-9._-]+)(?:\/.*)?$/i;

function packageRoot(specifier) {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/**
 * Extract external npm package names imported or required by a built ESM bundle.
 * Ignores relative paths, Node built-ins, `cloudflare:*`, and `@litscout/*`.
 */
export function extractExternalPackages(source) {
  const packages = new Set();
  const patterns = [
    /(?:^|[;\n])\s*(?:import|export)\s+(?:[^"'`\n;]*?\s+from\s+)?["']([^"'\n]+)["']/gm,
    /\b(?:import|__require|require)\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const spec = match[1];
      if (
        !spec ||
        spec.startsWith(".") ||
        spec.startsWith("/") ||
        spec.startsWith("node:") ||
        spec.startsWith("cloudflare:") ||
        !VALID_NPM_SPEC.test(spec)
      )
        continue;
      const root = packageRoot(spec);
      if (root.startsWith("@litscout/") || BUILTIN_NAMES.has(root)) continue;
      packages.add(root);
    }
  }
  return [...packages].sort();
}

/**
 * Audit a built `dist/` folder against the release dependency map so missing
 * runtime imports or dead packages (such as `drizzle-orm`, which is bundled
 * only into `worker.js`) fail loudly at bundle time.
 */
export function auditBundleDependencies(distDir, dependencyNames) {
  const runtimeImports = new Set();
  for (const file of ["index.js", "server.js"]) {
    const full = path.join(distDir, file);
    if (!existsSync(full)) {
      throw new Error(
        `Missing built entry ${full}. Run pnpm build before bundling.`,
      );
    }
    for (const pkg of extractExternalPackages(readFileSync(full, "utf8"))) {
      if (!CLOUDFLARE_ONLY_PACKAGES.has(pkg)) runtimeImports.add(pkg);
    }
  }

  const declared = new Set(dependencyNames);
  const missing = [...runtimeImports].filter((pkg) => !declared.has(pkg));
  const unused = [...declared].filter((pkg) => !runtimeImports.has(pkg));
  return {
    runtimeImports: [...runtimeImports].sort(),
    missing: missing.sort(),
    unused: unused.sort(),
  };
}

// Read the installed version directly from the package folder because some
// packages do not expose `./package.json` in their `exports` map.
function installedVersion(from, name) {
  return JSON.parse(
    readFileSync(path.join(from, "node_modules", name, "package.json"), "utf8"),
  ).version;
}

/** Build a self-contained server release folder at `outDir`. */
export function buildBundle(
  outDir,
  repoDir = path.resolve(import.meta.dirname, "../../.."),
) {
  const distDir = path.join(repoDir, "apps/cli/dist");
  const dependencies = Object.fromEntries([
    ...CLI_PACKAGES.map((name) => [name, installedVersion(repoDir, name)]),
    [
      "miniflare",
      installedVersion(path.join(repoDir, "apps/server"), "miniflare"),
    ],
  ]);

  const audit = auditBundleDependencies(distDir, Object.keys(dependencies));
  if (audit.missing.length || audit.unused.length) {
    throw new Error(
      `Bundle dependency drift detected (missing: [${audit.missing.join(", ")}], unused: [${audit.unused.join(", ")}])`,
    );
  }

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  cpSync(distDir, path.join(outDir, "dist"), { recursive: true });
  // Operations scripts (snapshot, re-sync, optional dep prune) ship with the release.
  cpSync(
    path.join(repoDir, "apps/server/scripts"),
    path.join(outDir, "scripts"),
    {
      recursive: true,
    },
  );
  // Systemd unit templates ship so an administrator installs them from the release.
  cpSync(
    path.join(repoDir, "apps/server/deploy"),
    path.join(outDir, "deploy"),
    {
      recursive: true,
    },
  );
  writeFileSync(
    path.join(outDir, "package.json"),
    `${JSON.stringify(
      {
        name: "litscout-server-bundle",
        private: true,
        license: "AGPL-3.0-or-later",
        type: "module",
        engines: { node: ">=22.23.0" },
        dependencies,
      },
      null,
      2,
    )}\n`,
  );
  return { out: outDir, dependencies };
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const out = process.argv[2];
  if (!out)
    throw new Error("usage: node apps/server/scripts/bundle.mjs OUT_DIR");
  console.log(JSON.stringify(buildBundle(out)));
}
