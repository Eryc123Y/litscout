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

const NON_IMPORT_CLAUSE_KEYWORDS = new Set([
  "const",
  "let",
  "var",
  "function",
  "class",
  "async",
  "default",
  "new",
  "return",
  "if",
  "for",
  "while",
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "yield",
  "await",
  "else",
  "do",
]);

function isIdentStart(code) {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function isIdentPart(code) {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function skipStringLiteral(source, start, quote) {
  let i = start + 1;
  let value = "";
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      if (i + 1 < source.length) value += source[i + 1];
      i += 2;
      continue;
    }
    if (ch === quote) return { end: i + 1, value };
    value += ch;
    i++;
  }
  return { end: source.length, value };
}

function skipRegexLiteral(source, start) {
  let i = start + 1;
  let inClass = false;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      i++;
      while (i < source.length && /[a-z]/i.test(source[i])) i++;
      return i;
    } else if (ch === "\n" || ch === "\r") {
      return start + 1;
    }
    i++;
  }
  return source.length;
}

function canPrecedeRegex(prev) {
  if (!prev) return true;
  if (prev.kind === "ident") return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  if (prev.kind !== "punct") return false;
  return prev.value !== ")" && prev.value !== "]";
}

/**
 * Tokenise JS/ESM source while skipping comments, regex literals, and plain
 * template literal text (descending only into `${...}` expressions).
 */
function tokenizeJs(source) {
  const tokens = [];
  const templateBraceDepths = [];
  let braceDepth = 0;
  let i = 0;

  const scanTemplateChunk = (start) => {
    let j = start;
    while (j < source.length) {
      const ch = source[j];
      if (ch === "\\") {
        j += 2;
        continue;
      }
      if (ch === "`") return j + 1;
      if (ch === "$" && source[j + 1] === "{") {
        templateBraceDepths.push(braceDepth);
        braceDepth++;
        tokens.push({ kind: "punct", value: "{" });
        return j + 2;
      }
      j++;
    }
    return source.length;
  };

  while (i < source.length) {
    const ch = source[i];
    if (ch <= " ") {
      i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2);
      i = nl === -1 ? source.length : nl + 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === "/" && canPrecedeRegex(tokens[tokens.length - 1])) {
      i = skipRegexLiteral(source, i);
      tokens.push({ kind: "regex", value: "" });
      continue;
    }
    if (ch === '"' || ch === "'") {
      const lit = skipStringLiteral(source, i, ch);
      tokens.push({ kind: "string", value: lit.value });
      i = lit.end;
      continue;
    }
    if (ch === "`") {
      tokens.push({ kind: "template", value: "" });
      i = scanTemplateChunk(i + 1);
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      tokens.push({ kind: "punct", value: "{" });
      i++;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      tokens.push({ kind: "punct", value: "}" });
      i++;
      if (
        templateBraceDepths.length > 0 &&
        templateBraceDepths[templateBraceDepths.length - 1] === braceDepth
      ) {
        templateBraceDepths.pop();
        i = scanTemplateChunk(i);
      }
      continue;
    }
    if (isIdentStart(source.charCodeAt(i))) {
      let j = i + 1;
      while (j < source.length && isIdentPart(source.charCodeAt(j))) j++;
      tokens.push({ kind: "ident", value: source.slice(i, j) });
      i = j;
      continue;
    }
    tokens.push({ kind: "punct", value: ch });
    i++;
  }
  return tokens;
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
 * Extract external npm package names imported or required by a built ESM bundle.
 * Handles multiline `esbuild` ESM import/export clauses and ignores comments,
 * regex literals, string literals, and plain template literal text.
 */
export function extractExternalPackages(source) {
  const tokens = tokenizeJs(source);
  const packages = new Set();

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = tokens[i - 1];
    if (tok.kind !== "ident") continue;
    if (prev && prev.kind === "punct" && prev.value === ".") continue;

    if (tok.value === "require" || tok.value === "__require") {
      if (
        tokens[i + 1]?.kind === "punct" &&
        tokens[i + 1]?.value === "(" &&
        tokens[i + 2]?.kind === "string" &&
        tokens[i + 3]?.kind === "punct" &&
        tokens[i + 3]?.value === ")"
      ) {
        recordExternalSpecifier(packages, tokens[i + 2].value);
        i += 3;
      }
      continue;
    }

    if (tok.value === "import" || tok.value === "export") {
      const next = tokens[i + 1];
      if (!next) continue;
      if (tok.value === "import" && next.kind === "string") {
        recordExternalSpecifier(packages, next.value);
        i++;
        continue;
      }
      if (
        tok.value === "import" &&
        next.kind === "punct" &&
        next.value === "(" &&
        tokens[i + 2]?.kind === "string" &&
        tokens[i + 3]?.kind === "punct" &&
        tokens[i + 3]?.value === ")"
      ) {
        recordExternalSpecifier(packages, tokens[i + 2].value);
        i += 3;
        continue;
      }

      // Scan single-line or multiline ESM `import ... from "pkg"` / `export ... from "pkg"`.
      let j = i + 1;
      let braceLevel = 0;
      while (j < tokens.length) {
        const cur = tokens[j];
        if (
          braceLevel === 0 &&
          cur.kind === "ident" &&
          cur.value === "from" &&
          tokens[j + 1]?.kind === "string"
        ) {
          recordExternalSpecifier(packages, tokens[j + 1].value);
          i = j + 1;
          break;
        }
        if (cur.kind === "punct" && cur.value === "{") {
          braceLevel++;
          j++;
          continue;
        }
        if (cur.kind === "punct" && cur.value === "}") {
          if (braceLevel === 0) break;
          braceLevel--;
          j++;
          continue;
        }
        if (cur.kind === "punct" && (cur.value === "," || cur.value === "*")) {
          j++;
          continue;
        }
        if (cur.kind === "ident") {
          if (braceLevel === 0 && NON_IMPORT_CLAUSE_KEYWORDS.has(cur.value))
            break;
          j++;
          continue;
        }
        // Any other token (`=`, `(`, `;`, string, etc.) ends an import/export clause.
        break;
      }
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
