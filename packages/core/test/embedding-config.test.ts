import { describe, expect, it } from "vitest";
import {
  defineConfig,
  toWorkerEmbeddingConfig,
  validateConfig,
} from "../src/index";

describe("embeddings config schema", () => {
  it("defaults to strictly disabled with SPECTER3 256-dim float32 defaults", () => {
    const config = defineConfig({});
    expect(config.embeddings.enabled).toBe(false);
    expect(config.embeddings.model).toBe("allenai/specter3-small");
    expect(config.embeddings.dimensions).toBe(256);
    expect(config.embeddings.quantization).toBe("float32");
    expect(config.embeddings.batchSize).toBe(32);
    expect(config.embeddings.semanticRecall.enabled).toBe(false);
    expect(config.embeddings.tasteRanking.enabled).toBe(false);
    expect(config.embeddings.tasteRanking.linearMinLabeled).toBe(80);
  });

  it("accepts loopback HTTP and public HTTPS baseUrls when enabled", () => {
    for (const baseUrl of [
      "http://127.0.0.1:8080/v1",
      "http://localhost:8080/v1",
      "http://[::1]:8080/v1",
      "https://127.0.0.1:8443/v1",
      "https://embeddings.example.com/v1",
      "https://embed.tailnet.ts.net/v1",
    ]) {
      const cfg = defineConfig({
        embeddings: {
          enabled: true,
          baseUrl,
          apiKeyEnv: "EMBEDDINGS_API_KEY",
          dimensions: 256,
          quantization: "binary",
        },
      });
      expect(cfg.embeddings.enabled).toBe(true);
      expect(cfg.embeddings.baseUrl).toBe(baseUrl);
      const workerCfg = toWorkerEmbeddingConfig(cfg.embeddings);
      expect(workerCfg).toEqual({
        enabled: true,
        baseUrl,
        model: "allenai/specter3-small",
        dimensions: 256,
        quantization: "binary",
        queryInstruction: cfg.embeddings.queryInstruction,
        timeoutMs: 15_000,
        maxRetries: 2,
      });
      expect("apiKeyEnv" in workerCfg).toBe(false);
    }
  });

  it("rejects unsafe endpoints, missing baseUrl when enabled, bad binary dims, and blocked env prefixes", () => {
    expect(() => validateConfig({ embeddings: { enabled: true } })).toThrow(
      /baseUrl is required/,
    );

    for (const unsafeUrl of [
      "http://remote.example.com/v1",
      "https://169.254.169.254/v1",
      "https://10.0.0.1/v1",
      "https://192.168.1.1/v1",
      "https://[fd00::1]/v1",
      "https://0.0.0.0/v1",
      "https://embed.internal/v1",
      "https://sidecar.local/v1",
    ]) {
      expect(
        () =>
          validateConfig({
            embeddings: {
              enabled: true,
              baseUrl: unsafeUrl,
            },
          }),
        unsafeUrl,
      ).toThrow(/loopback|public HTTPS/);
    }

    expect(() =>
      validateConfig({
        embeddings: {
          enabled: true,
          baseUrl: "https://user:pass@127.0.0.1:8080/v1",
        },
      }),
    ).toThrow(/credentials/);

    expect(() =>
      validateConfig({
        embeddings: {
          enabled: true,
          baseUrl: "http://127.0.0.1:8080/v1?x=1",
        },
      }),
    ).toThrow(/query or fragment/);

    expect(() =>
      validateConfig({
        embeddings: {
          enabled: true,
          baseUrl: "http://127.0.0.1:8080/v1",
          dimensions: 100,
          quantization: "binary",
        },
      }),
    ).toThrow(/multiple of 8/);

    expect(() =>
      validateConfig({
        embeddings: {
          enabled: true,
          baseUrl: "http://127.0.0.1:8080/v1",
          apiKeyEnv: "AWS_SECRET_KEY",
        },
      }),
    ).toThrow(/_API_KEY/);
  });
});
