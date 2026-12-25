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
import ts from "typescript";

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

function recordExternalSpecifier(packages, spec) {
  if (
    !spec ||
    spec.startsWith(".") ||
    spec.startsWith("/") ||
    spec.startsWith("node:") ||
    spec.startsWith("cloudflare:") ||
    !VALID_NPM_SPEC.test(spec)
  ) {
    return;
  }
  const root = packageRoot(spec);
  if (root.startsWith("@litscout/") || BUILTIN_NAMES.has(root)) return;
  packages.add(root);
}

/**
 * Extract external npm package names imported or required by a built JS/ESM
 * bundle using TypeScript's JS AST parser (matching `tools/audit.mjs`).
 *
 * Handles multiline `esbuild` ESM import/export clauses, dynamic `import()`
 * (including import attributes), and bare `require()`/`__require()` calls while
 * remaining immune to comments, regex/division ambiguity, strings, and templates.
 */
export function extractExternalPackages(source, fileName = "bundle.mjs") {
  const packages = new Set();
  const ast = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  );
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      recordExternalSpecifier(packages, node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const firstArg = node.arguments[0];
      if (
        ts.isStringLiteralLike(firstArg) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) &&
            (node.expression.text === "require" ||
              node.expression.text === "__require")))
      ) {
        recordExternalSpecifier(packages, firstArg.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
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
    for (const pkg of extractExternalPackages(
      readFileSync(full, "utf8"),
      file,
    )) {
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
