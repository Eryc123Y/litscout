import { bindings, defineConfig, exports, triggers } from "cf/config";

// Reference Cloudflare CLI (`cf`) configuration template for manual self-hosting.
// `litscout deploy` generates a prebuilt Build Output Specification v1 tree under
// `~/.config/litscout/.cloudflare/output/v1` and runs `cf deploy --prebuilt`, which
// requires no local bundler. Manual `cf deploy` from this file requires a build
// plugin such as `@cloudflare/vite-plugin`.
export default defineConfig({
  worker: {
    name: "your-worker-name",
    compatibilityDate: "2026-10-01",
    compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
    entrypoint: "dist/bundle/worker.js",
    assets: {
      runWorkerFirst: true,
    },
    triggers: [
      triggers.scheduled({
        schedule: "0 2 * * *",
      }),
    ],
    env: {
      PUBLIC_URL: bindings.text("https://YOUR_WORKER_HOST"),
      DB: bindings.d1({
        name: "your-worker-name-db",
        id: "YOUR_DATABASE_ID",
      }),
      OAUTH_KV: bindings.kv({
        id: "KV_NAMESPACE_ID",
      }),
      SOURCE_LIMITER: bindings.durableObject({
        worker: "your-worker-name",
        exportName: "SourceLimiter",
      }),
      PAIRING_STORE: bindings.durableObject({
        worker: "your-worker-name",
        exportName: "PairingStore",
      }),
      ASSETS: bindings.assets(),
    },
    exports: {
      SourceLimiter: exports.durableObject({
        storage: "sqlite",
      }),
      PairingStore: exports.durableObject({
        storage: "sqlite",
      }),
    },
  },
});
