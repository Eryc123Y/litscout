import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const bundleScript = path.resolve("apps/server/scripts/bundle.mjs");
const pruneScript = path.resolve("apps/server/scripts/prune-optional-deps.mjs");

type BundleModule = {
  CLI_PACKAGES: string[];
  extractExternalPackages: (source: string) => string[];
  auditBundleDependencies: (
    distDir: string,
    dependencyNames: string[],
  ) => { runtimeImports: string[]; missing: string[]; unused: string[] };
  buildBundle: (
    outDir: string,
    repoDir?: string,
  ) => { out: string; dependencies: Record<string, string> };
};

type PruneModule = {
  pruneOptionalDeps: (
    releaseDir: string,
    options?: { dryRun?: boolean },
  ) => {
    releaseDir: string;
    dryRun: boolean;
    removed: { package: string; bytes: number }[];
    reclaimedBytes: number;
  };
};

describe("server release bundle dependency audit", () => {
  it("excludes dead drizzle-orm from CLI_PACKAGES and extracts external imports accurately", async () => {
    const mod = (await import(
      pathToFileURL(bundleScript).href
    )) as BundleModule;
    expect(mod.CLI_PACKAGES).not.toContain("drizzle-orm");
    expect(mod.CLI_PACKAGES).toEqual(
      expect.arrayContaining([
        "cheerio",
        "csv-parse",
        "fast-xml-parser",
        "jiti",
        "pdfjs-dist",
        "ulid",
        "zod",
      ]),
    );

    const sample = [
      'import { z } from "zod";',
      "import {\n  load,\n  html,\n} from 'cheerio';",
      'export {\n  ulid,\n} from "ulid";',
      'import fs from "node:fs";',
      'import { Buffer } from "buffer";',
      'import { defineConfig } from "@litscout/core/config";',
      'import helper from "./local.js";',
      'const mod = await import("pdfjs-dist/legacy/build/pdf.mjs");',
      'const cfg = await import("csv-parse/sync", { with: { type: "json" } });',
      'const xml = __require("fast-xml-parser");',
      'const cf = await import("@cloudflare/build-output-utils");',
      'const a = 1 / 2; const u = "https://example.com"; const fake = "import x from \\"evil-pkg\\"";',
      'const ratio = 100 / total; const label = "a/b";',
      'if (x) /"/g.test(x);',
      "const d = mod.default / 2;",
      'export default /"/g;',
      'const re = /"require(\\"regex-fake\\")"/g;',
      '// require("comment-fake")',
      '/* import foo from "block-comment-fake"; */',
      "const text = \"Cannot import('string-fake') or require('string-fake-2')\";",
      'const tpl = `\nimport x from "template-fake";\n${await import("jiti")}\n`;',
      'const obj = { require(x) { return x; } }; obj.require("method-fake");',
      'export const message = "from \\"export-const-fake\\"";',
    ].join("\n");
    expect(mod.extractExternalPackages(sample)).toEqual([
      "@cloudflare/build-output-utils",
      "cheerio",
      "csv-parse",
      "fast-xml-parser",
      "jiti",
      "pdfjs-dist",
      "ulid",
      "zod",
    ]);
  });

  it("flags both missing and unused release dependencies in auditBundleDependencies", async () => {
    const mod = (await import(
      pathToFileURL(bundleScript).href
    )) as BundleModule;
    const dir = mkdtempSync(path.join(tmpdir(), "litscout-bundle-audit-"));
    try {
      writeFileSync(
        path.join(dir, "index.js"),
        'import { z } from "zod";\nimport { parse } from "csv-parse/sync";\nimport "@cloudflare/build-output-utils";\n',
      );
      writeFileSync(
        path.join(dir, "server.js"),
        'import { Miniflare } from "miniflare";\n',
      );

      expect(
        mod.auditBundleDependencies(dir, ["zod", "csv-parse", "miniflare"]),
      ).toEqual({
        runtimeImports: ["csv-parse", "miniflare", "zod"],
        missing: [],
        unused: [],
      });

      expect(
        mod.auditBundleDependencies(dir, ["zod", "drizzle-orm", "miniflare"]),
      ).toEqual({
        runtimeImports: ["csv-parse", "miniflare", "zod"],
        missing: ["csv-parse"],
        unused: ["drizzle-orm"],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches built apps/cli/dist bundles when present", async () => {
    const mod = (await import(
      pathToFileURL(bundleScript).href
    )) as BundleModule;
    const distDir = path.resolve("apps/cli/dist");
    if (
      !existsSync(path.join(distDir, "index.js")) ||
      !existsSync(path.join(distDir, "server.js"))
    ) {
      return;
    }
    const audit = mod.auditBundleDependencies(distDir, [
      ...mod.CLI_PACKAGES,
      "miniflare",
    ]);
    expect(audit.missing).toEqual([]);
    expect(audit.unused).toEqual([]);

    const out = mkdtempSync(path.join(tmpdir(), "litscout-bundle-out-"));
    try {
      const result = mod.buildBundle(out);
      const pkg = JSON.parse(
        readFileSync(path.join(out, "package.json"), "utf8"),
      );
      expect(pkg.dependencies).not.toHaveProperty("drizzle-orm");
      expect(Object.keys(pkg.dependencies).sort()).toEqual(
        [...mod.CLI_PACKAGES, "miniflare"].sort(),
      );
      expect(
        existsSync(path.join(out, "scripts/prune-optional-deps.mjs")),
      ).toBe(true);
      expect(result.out).toBe(out);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe("prune-optional-deps.mjs", () => {
  function makeReleaseFixture() {
    const root = mkdtempSync(path.join(tmpdir(), "litscout-prune-fixture-"));
    const put = (rel: string, bytes: number) => {
      const full = path.join(root, "node_modules", rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, Buffer.alloc(bytes, 1));
    };
    put("@napi-rs/canvas/index.js", 1024);
    put("@napi-rs/canvas-linux-x64-gnu/canvas.node", 4096);
    put("@napi-rs/other-keep/index.js", 512);
    put("sharp/lib/index.js", 2048);
    put("@img/sharp-linux-x64/sharp.node", 3072);
    put("@img/sharp-libvips-linux-x64/libvips.so", 8192);
    put("@img/colour/index.js", 256);
    put("workerd/bin/workerd", 16384);
    put("@cloudflare/workerd-linux-64/bin/workerd", 32768);
    put("zod/index.js", 512);
    return root;
  }

  it("supports --dry-run without deleting files and prunes only canvas/sharp trees while keeping workerd", async () => {
    const mod = (await import(pathToFileURL(pruneScript).href)) as PruneModule;
    const root = makeReleaseFixture();
    try {
      const preview = mod.pruneOptionalDeps(root, { dryRun: true });
      expect(preview.dryRun).toBe(true);
      expect(preview.removed.map((entry) => entry.package)).toEqual([
        "@img/colour",
        "@img/sharp-libvips-linux-x64",
        "@img/sharp-linux-x64",
        "@napi-rs/canvas",
        "@napi-rs/canvas-linux-x64-gnu",
        "sharp",
      ]);
      expect(preview.reclaimedBytes).toBe(
        1024 + 4096 + 2048 + 3072 + 8192 + 256,
      );
      expect(existsSync(path.join(root, "node_modules/sharp"))).toBe(true);

      const applied = mod.pruneOptionalDeps(root, { dryRun: false });
      expect(applied.reclaimedBytes).toBe(preview.reclaimedBytes);
      expect(existsSync(path.join(root, "node_modules/sharp"))).toBe(false);
      expect(existsSync(path.join(root, "node_modules/@img"))).toBe(false);
      expect(existsSync(path.join(root, "node_modules/@napi-rs/canvas"))).toBe(
        false,
      );
      // Preserves unrelated siblings under @napi-rs, workerd, @cloudflare/workerd-*, and zod.
      expect(
        existsSync(
          path.join(root, "node_modules/@napi-rs/other-keep/index.js"),
        ),
      ).toBe(true);
      expect(
        existsSync(path.join(root, "node_modules/workerd/bin/workerd")),
      ).toBe(true);
      expect(
        existsSync(
          path.join(
            root,
            "node_modules/@cloudflare/workerd-linux-64/bin/workerd",
          ),
        ),
      ).toBe(true);
      expect(existsSync(path.join(root, "node_modules/zod/index.js"))).toBe(
        true,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores symlinks and works via the CLI --json interface", () => {
    const root = mkdtempSync(path.join(tmpdir(), "litscout-prune-cli-"));
    const outside = mkdtempSync(path.join(tmpdir(), "litscout-prune-outside-"));
    try {
      writeFileSync(path.join(outside, "keep.txt"), "safe");
      mkdirSync(path.join(root, "node_modules"), { recursive: true });
      symlinkSync(outside, path.join(root, "node_modules/sharp"));

      const raw = execFileSync("node", [pruneScript, root, "--json"], {
        encoding: "utf8",
      });
      const parsed = JSON.parse(raw);
      expect(parsed.removed).toEqual([]);
      expect(existsSync(path.join(outside, "keep.txt"))).toBe(true);

      // Top-level node_modules symlink must also be ignored.
      const symRoot = mkdtempSync(
        path.join(tmpdir(), "litscout-prune-symroot-"),
      );
      const extModules = mkdtempSync(
        path.join(tmpdir(), "litscout-prune-extmods-"),
      );
      try {
        mkdirSync(path.join(extModules, "sharp"), { recursive: true });
        writeFileSync(path.join(extModules, "sharp/index.js"), "keep");
        symlinkSync(extModules, path.join(symRoot, "node_modules"));
        const symRaw = execFileSync("node", [pruneScript, symRoot, "--json"], {
          encoding: "utf8",
        });
        expect(JSON.parse(symRaw).removed).toEqual([]);
        expect(existsSync(path.join(extModules, "sharp/index.js"))).toBe(true);
      } finally {
        rmSync(symRoot, { recursive: true, force: true });
        rmSync(extModules, { recursive: true, force: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
