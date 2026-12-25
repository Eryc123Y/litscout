import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { defineConfig } from "@litscout/core";
import { doctorCommand } from "../src/doctor-command";
import { probeAccessOnboarding } from "../src/doctor-onboarding";
import type { SetupDeps } from "../src/command-types";
import { doctorResponse } from "./helpers/doctor";

const TEAM_DOMAIN = "demo-team.cloudflareaccess.com";
const PUBLIC_URL = "https://worker.example.workers.dev";
const WEB_URL = "https://reader.example.org";

async function runDoctor(
  fetchImpl: (
    input: URL | RequestInfo,
    init?: RequestInit,
  ) => Promise<Response>,
  configOverrides: Parameters<typeof defineConfig>[0] = {},
  options: { live?: boolean; env?: Record<string, string | undefined> } = {},
) {
  const dir = await mkdtemp(path.join(tmpdir(), "litscout-doctor-onboarding-"));
  try {
    const deps = {
      cwd: dir,
      dir,
      env: options.env ?? {},
      run: vi.fn(async (args: string[]) =>
        args[0] === "--version"
          ? "1.1.0"
          : args[0] === "auth"
            ? '{"authenticated":true}'
            : "[]",
      ),
      flow: {
        token: "fixture-token",
        preflight: vi.fn(async () => ({ client: "claude", usable: true })),
      },
      fetch: fetchImpl,
    } as unknown as SetupDeps;
    const config = defineConfig({
      instance: { publicUrl: PUBLIC_URL, webUrl: WEB_URL },
      access: { teamDomain: TEAM_DOMAIN, aud: "aud-tag-123" },
      agent: { mode: "none" },
      ...configOverrides,
    });
    return await doctorCommand(deps, config, "fixture", undefined, {
      live: options.live ?? true,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function healthyOnboardingFetch(
  overrides: Record<string, () => Response | Promise<Response>> = {},
) {
  return async (input: URL | RequestInfo) => {
    const url = new URL(String(input));
    const key = `${url.origin}${url.pathname}`;
    if (overrides[key]) return overrides[key]!();
    if (url.origin === PUBLIC_URL) {
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return Response.json({
          resource: `${PUBLIC_URL}/mcp`,
          authorization_servers: [PUBLIC_URL],
        });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: PUBLIC_URL,
          authorization_endpoint: `${PUBLIC_URL}/authorize`,
          token_endpoint: `${PUBLIC_URL}/token`,
          registration_endpoint: `${PUBLIC_URL}/register`,
        });
      }
      if (url.pathname === "/mcp") {
        return new Response(null, {
          status: 401,
          headers: {
            "www-authenticate": `Bearer resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp"`,
          },
        });
      }
      if (url.pathname === "/api/v1/embeddings/status") {
        return Response.json({
          success: true,
          data: {
            enabled: true,
            querySearchEnabled: true,
            model: "allenai/specter3-small",
            dimensions: 256,
            quantization: "float32",
            totalPapers: 100,
            embeddedCount: 42,
            coverageRatio: 0.42,
            models: [],
          },
        });
      }
      return doctorResponse(url);
    }
    if (
      url.origin === `https://${TEAM_DOMAIN}` &&
      url.pathname === "/cdn-cgi/access/certs"
    ) {
      return Response.json({ keys: [{ kid: "k1", kty: "RSA" }] });
    }
    if (url.origin === WEB_URL) {
      if (url.pathname === "/api/v1/instance") {
        return Response.json({
          success: true,
          data: { name: "LitScout", publicFeed: false },
        });
      }
      if (url.pathname === "/app/" || url.pathname === "/api/v1/feed/days") {
        return new Response(null, {
          status: 302,
          headers: {
            location: `https://${TEAM_DOMAIN}/cdn-cgi/access/login/reader.example.org`,
          },
        });
      }
    }
    throw new Error(`Unexpected URL: ${url.href}`);
  };
}

describe("doctor --live onboarding diagnostics (R5)", () => {
  it("passes live OAuth and Cloudflare Access boundary probes on a healthy deployment", async () => {
    const result = await runDoctor(healthyOnboardingFetch());
    expect(result.failed).toBe(false);
    expect(result.data.checks).toMatchObject({
      access: { ok: true, configured: true },
      accessLive: {
        ok: true,
        certs: true,
        instanceBypass: true,
        appProtected: true,
        apiProtected: true,
      },
      oauth: {
        ok: true,
        protectedResource: true,
        authorizationServer: true,
        mcpChallenge: true,
      },
    });
  });

  it("skips live onboarding probes when --live is not set", async () => {
    const seen: string[] = [];
    const result = await runDoctor(
      async (input) => {
        const url = new URL(String(input));
        seen.push(url.href);
        return doctorResponse(url);
      },
      {},
      { live: false },
    );
    expect(result.failed).toBe(false);
    expect(result.data.checks).not.toHaveProperty("oauth");
    expect(result.data.checks).not.toHaveProperty("accessLive");
    expect(
      seen.some((u) => u.includes(".well-known") || u.includes("cdn-cgi")),
    ).toBe(false);
  });

  it("diagnoses Cloudflare Access mistakenly placed on the workers.dev API/MCP origin", async () => {
    const result = await runDoctor(
      healthyOnboardingFetch({
        [`${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp`]: () =>
          new Response(null, {
            status: 302,
            headers: {
              location: `https://${TEAM_DOMAIN}/cdn-cgi/access/login/worker.example.workers.dev`,
            },
          }),
      }),
    );
    expect(result.failed).toBe(true);
    expect(result.data.checks.oauth).toMatchObject({
      ok: false,
      accessIntercepted: true,
      hint: expect.stringMatching(
        /Remove Cloudflare Access from instance\.publicUrl/i,
      ),
    });
  });

  it("rejects mismatched OAuth resource origin and missing /mcp 401 Bearer challenge", async () => {
    const mismatch = await runDoctor(
      healthyOnboardingFetch({
        [`${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp`]: () =>
          Response.json({
            resource: "https://other-worker.example.workers.dev/mcp",
            authorization_servers: [PUBLIC_URL],
          }),
      }),
    );
    expect(mismatch.failed).toBe(true);
    expect(mismatch.data.checks.oauth).toMatchObject({
      ok: false,
      protectedResource: false,
      hint: expect.stringMatching(/OAuth discovery metadata failed/i),
    });

    const openMcp = await runDoctor(
      healthyOnboardingFetch({
        [`${PUBLIC_URL}/mcp`]: () => new Response("ok", { status: 200 }),
      }),
    );
    expect(openMcp.failed).toBe(true);
    expect(openMcp.data.checks.oauth).toMatchObject({
      ok: false,
      mcpChallenge: false,
      hint: expect.stringMatching(/HTTP 401 Bearer challenge/i),
    });
  });

  it("diagnoses bad teamDomain JWKS, missing Bypass app, unprotected /app/, and 503 private API", async () => {
    const badCerts = await runDoctor(
      healthyOnboardingFetch({
        [`https://${TEAM_DOMAIN}/cdn-cgi/access/certs`]: () =>
          new Response("not found", { status: 404 }),
      }),
    );
    expect(badCerts.failed).toBe(true);
    expect(badCerts.data.checks.accessLive).toMatchObject({
      ok: false,
      certs: false,
      hint: expect.stringMatching(/access\.teamDomain/i),
    });

    const missingBypass = await runDoctor(
      healthyOnboardingFetch({
        [`${WEB_URL}/api/v1/instance`]: () =>
          new Response(null, {
            status: 302,
            headers: {
              location: `https://${TEAM_DOMAIN}/cdn-cgi/access/login/reader.example.org`,
            },
          }),
      }),
    );
    expect(missingBypass.failed).toBe(true);
    expect(missingBypass.data.checks.accessLive).toMatchObject({
      ok: false,
      instanceBypass: false,
      hint: expect.stringMatching(/Bypass-for-Everyone/i),
    });

    const openApp = await runDoctor(
      healthyOnboardingFetch({
        [`${WEB_URL}/app/`]: () =>
          new Response("<!doctype html>", { status: 200 }),
      }),
    );
    expect(openApp.failed).toBe(true);
    expect(openApp.data.checks.accessLive).toMatchObject({
      ok: false,
      appProtected: false,
      hint: expect.stringMatching(/HTTP 200 without Cloudflare Access/i),
    });

    const missingAud = await runDoctor(
      healthyOnboardingFetch({
        [`${WEB_URL}/api/v1/feed/days`]: () =>
          Response.json({ success: false }, { status: 503 }),
      }),
    );
    expect(missingAud.failed).toBe(true);
    expect(missingAud.data.checks.accessLive).toMatchObject({
      ok: false,
      apiProtected: false,
      hint: expect.stringMatching(/HTTP 503.*ACCESS_TEAM_DOMAIN/i),
    });

    // Origin Worker HTTP 401 JSON means the request bypassed Cloudflare Access
    // and hit `privateAuth` directly, so accessLive must fail on both routes.
    const worker401App = await runDoctor(
      healthyOnboardingFetch({
        [`${WEB_URL}/app/`]: () =>
          Response.json(
            {
              success: false,
              error: { code: "UNAUTHORIZED", message: "Unauthorized" },
            },
            { status: 401 },
          ),
      }),
      {
        instance: { publicUrl: PUBLIC_URL, webUrl: `${WEB_URL}/` },
      },
    );
    expect(worker401App.failed).toBe(true);
    expect(worker401App.data.checks.accessLive).toMatchObject({
      ok: false,
      appProtected: false,
      hint: expect.stringMatching(/reached the Worker directly \(HTTP 401\)/i),
    });
    expect(worker401App.data.checks.accessLive?.hint).not.toContain("//app/");

    const worker401Api = await runDoctor(
      healthyOnboardingFetch({
        [`${WEB_URL}/api/v1/feed/days`]: () =>
          Response.json(
            {
              success: false,
              error: { code: "UNAUTHORIZED", message: "Unauthorized" },
            },
            { status: 401 },
          ),
      }),
    );
    expect(worker401Api.failed).toBe(true);
    expect(worker401Api.data.checks.accessLive).toMatchObject({
      ok: false,
      apiProtected: false,
      hint: expect.stringMatching(
        /reached the Worker directly \(HTTP 401\).*Cf-Access-Jwt-Assertion/i,
      ),
    });
  });

  it("returns null from probeAccessOnboarding when webUrl is non-HTTPS or teamDomain is invalid", async () => {
    const fetchSpy = vi.fn();
    const deps = { fetch: fetchSpy } as unknown as SetupDeps;
    expect(
      await probeAccessOnboarding(
        deps,
        defineConfig({
          instance: { webUrl: "http://127.0.0.1:8787" },
          access: { teamDomain: TEAM_DOMAIN, aud: "aud-tag-123" },
        }),
      ),
    ).toBeNull();
    expect(
      await probeAccessOnboarding(
        deps,
        defineConfig({
          instance: { webUrl: WEB_URL },
          access: { teamDomain: "team.example.org", aud: "aud-tag-123" },
        }),
      ),
    ).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not allow spoofed redirect hostnames to count as Cloudflare Access protection", async () => {
    const spoofed = await runDoctor(
      healthyOnboardingFetch({
        [`${WEB_URL}/app/`]: () =>
          new Response(null, {
            status: 302,
            headers: {
              location: `https://evil.example/?next=https://${TEAM_DOMAIN}/login`,
            },
          }),
      }),
    );
    expect(spoofed.failed).toBe(true);
    expect(spoofed.data.checks.accessLive).toMatchObject({
      ok: false,
      appProtected: false,
    });
  });

  it("gives distinct hints when webUrl equals publicUrl or teamDomain lacks .cloudflareaccess.com", async () => {
    const sameHost = await runDoctor(
      async (input) => doctorResponse(new URL(String(input))),
      {
        instance: { publicUrl: PUBLIC_URL, webUrl: PUBLIC_URL },
        access: { teamDomain: TEAM_DOMAIN, aud: "aud-tag-123" },
      },
      { live: false },
    );
    expect(sameHost.failed).toBe(true);
    expect(sameHost.data.checks.access).toMatchObject({
      ok: false,
      hint: expect.stringMatching(/separate HTTPS hostnames/i),
    });

    const badDomain = await runDoctor(
      async (input) => doctorResponse(new URL(String(input))),
      {
        instance: { publicUrl: PUBLIC_URL, webUrl: WEB_URL },
        access: { teamDomain: "team.example.com", aud: "aud-tag-123" },
      },
      { live: false },
    );
    expect(badDomain.failed).toBe(true);
    expect(badDomain.data.checks.access).toMatchObject({
      ok: false,
      hint: expect.stringMatching(/\.cloudflareaccess\.com/i),
    });
  });

  it("checks opt-in embeddings config offline and probes provider + status under --live", async () => {
    const offline = await runDoctor(
      async (input) => doctorResponse(new URL(String(input))),
      {
        embeddings: {
          enabled: true,
          baseUrl: "http://127.0.0.1:8088/v1",
          apiKeyEnv: "EMBEDDINGS_API_KEY",
        },
      },
      { live: false, env: {} },
    );
    expect(offline.failed).toBe(true);
    expect(offline.data.checks.embeddings).toMatchObject({
      ok: false,
      hint: expect.stringMatching(/EMBEDDINGS_API_KEY/),
    });
    expect(offline.data.warnings.join("\n")).toMatch(
      /loopback address while runtime is cloudflare/i,
    );

    const okEmbed = () =>
      Response.json({
        data: [
          {
            index: 0,
            embedding: Array.from({ length: 256 }, (_, i) => (i === 0 ? 1 : 0)),
          },
        ],
      });

    const live = await runDoctor(
      healthyOnboardingFetch({
        "http://127.0.0.1:8088/v1/embeddings": okEmbed,
      }),
      {
        embeddings: {
          enabled: true,
          baseUrl: "http://127.0.0.1:8088/v1",
          apiKeyEnv: "EMBEDDINGS_API_KEY",
          maxRetries: 0,
        },
      },
      { live: true, env: { EMBEDDINGS_API_KEY: "test-key" } },
    );
    expect(live.failed).toBe(false);
    expect(live.data.checks.embeddings).toMatchObject({
      ok: true,
      providerReachable: true,
      storedEmbeddings: 42,
    });

    const providerDown = await runDoctor(
      healthyOnboardingFetch({
        "http://127.0.0.1:8088/v1/embeddings": () =>
          new Response("bad request", { status: 400 }),
      }),
      {
        embeddings: {
          enabled: true,
          baseUrl: "http://127.0.0.1:8088/v1",
          maxRetries: 0,
        },
      },
      { live: true },
    );
    expect(providerDown.failed).toBe(true);
    expect(providerDown.data.checks.embeddings).toMatchObject({
      ok: false,
      providerReachable: false,
      hint: expect.stringMatching(/HTTP 400/i),
    });

    const statusDown = await runDoctor(
      healthyOnboardingFetch({
        "http://127.0.0.1:8088/v1/embeddings": okEmbed,
        [`${PUBLIC_URL}/api/v1/embeddings/status`]: () =>
          new Response("error", { status: 500 }),
      }),
      {
        embeddings: {
          enabled: true,
          baseUrl: "http://127.0.0.1:8088/v1",
          maxRetries: 0,
        },
      },
      { live: true },
    );
    expect(statusDown.failed).toBe(true);
    expect(statusDown.data.checks.embeddings).toMatchObject({
      ok: false,
      providerReachable: true,
      storedEmbeddings: null,
      hint: expect.stringMatching(/embeddings\/status/i),
    });

    const remoteDisabled = await runDoctor(
      healthyOnboardingFetch({
        "http://127.0.0.1:8088/v1/embeddings": okEmbed,
        [`${PUBLIC_URL}/api/v1/embeddings/status`]: () =>
          Response.json({
            success: true,
            data: {
              enabled: false,
              model: null,
              dimensions: null,
              quantization: null,
              totalPapers: 100,
              embeddedCount: 0,
              coverageRatio: 0,
              models: [],
            },
          }),
      }),
      {
        embeddings: {
          enabled: true,
          baseUrl: "http://127.0.0.1:8088/v1",
          maxRetries: 0,
        },
      },
      { live: true },
    );
    expect(remoteDisabled.failed).toBe(true);
    expect(remoteDisabled.data.checks.embeddings).toMatchObject({
      ok: false,
      providerReachable: true,
      storedEmbeddings: 0,
      hint: expect.stringMatching(/reports embeddings disabled/i),
    });

    const remoteDrift = await runDoctor(
      healthyOnboardingFetch({
        "http://127.0.0.1:8088/v1/embeddings": okEmbed,
        [`${PUBLIC_URL}/api/v1/embeddings/status`]: () =>
          Response.json({
            success: true,
            data: {
              enabled: true,
              model: "allenai/specter3-base",
              dimensions: 768,
              quantization: "int8",
              totalPapers: 100,
              embeddedCount: 12,
              coverageRatio: 0.12,
              models: [],
            },
          }),
      }),
      {
        embeddings: {
          enabled: true,
          baseUrl: "http://127.0.0.1:8088/v1",
          maxRetries: 0,
        },
      },
      { live: true },
    );
    expect(remoteDrift.failed).toBe(true);
    expect(remoteDrift.data.checks.embeddings).toMatchObject({
      ok: false,
      providerReachable: true,
      storedEmbeddings: 12,
      hint: expect.stringMatching(/differs from local config/i),
    });
  });
});
