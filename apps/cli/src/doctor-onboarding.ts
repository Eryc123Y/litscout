/**
 * Live onboarding diagnostics for `litscout doctor --live` and opt-in embedding
 * health checks.
 *
 * Isolates live OAuth discovery probes, Cloudflare Access boundary probes, and
 * embedding provider checks from the base `doctorCommand` so non-live `doctor`
 * runs stay fast, deterministic, and backward-compatible with offline configs.
 */

import { z } from "zod";
import type { LitScoutConfig } from "@litscout/core";
import {
  apiOrigin,
  httpsBrowserOrigin,
  loopbackHost,
} from "@litscout/core/config";
import { isLoopbackEmbeddingUrl } from "@litscout/core/embedding-config";
import type { Runtime } from "@litscout/pipeline/server-contracts";
import {
  embeddingsStatusPath,
  embeddingsStatusSchema,
} from "@litscout/pipeline/embedding-contracts";
import { createEmbeddingProvider } from "@litscout/pipeline/embeddings/index";
import type { SetupDeps } from "./command-types";
import { credential } from "./flow-runtime";

const PROBE_TIMEOUT_MS = 10_000;

const protectedResourceSchema = z.object({
  resource: z.string().min(1),
  authorization_servers: z.array(z.string().min(1)).min(1),
});

const authorizationServerSchema = z.object({
  issuer: z.string().min(1),
  authorization_endpoint: z.string().min(1),
  token_endpoint: z.string().min(1),
  registration_endpoint: z.string().min(1),
});

const accessCertsSchema = z.object({
  keys: z.array(z.unknown()).min(1),
});

const instanceEnvelopeSchema = z.object({
  success: z.literal(true),
  data: z.record(z.string(), z.unknown()),
});

export interface OAuthOnboardingCheck {
  readonly ok: boolean;
  readonly protectedResource: boolean;
  readonly authorizationServer: boolean;
  readonly mcpChallenge: boolean;
  readonly accessIntercepted?: boolean;
  readonly hint?: string;
}

export interface AccessLiveCheck {
  readonly ok: boolean;
  readonly certs: boolean;
  readonly instanceBypass: boolean;
  readonly appProtected: boolean;
  readonly apiProtected: boolean;
  readonly hint?: string;
}

export interface EmbeddingsDoctorResult {
  readonly check: {
    readonly ok: boolean;
    readonly model: string;
    readonly dimensions: number;
    readonly quantization: string;
    readonly providerReachable?: boolean;
    readonly storedEmbeddings?: number | null;
    readonly hint?: string;
  };
  readonly warnings: string[];
}

/**
 * Check whether an HTTP response is a 3xx redirect to Cloudflare Access.
 * Uses strict URL parsing and hostname matching so untrusted query strings or
 * lookalike suffixes cannot spoof a valid Access challenge.
 */
function isAccessRedirect(
  response: Response | null,
  requestUrl: URL,
  expectedTeamDomain?: string,
): boolean {
  if (!response || response.status < 300 || response.status >= 400)
    return false;
  const location = response.headers.get("location");
  if (!location) return false;
  try {
    const dest = new URL(location, requestUrl);
    if (dest.protocol !== "https:") return false;
    const host = dest.hostname.toLowerCase();
    if (expectedTeamDomain) return host === expectedTeamDomain.toLowerCase();
    return host.endsWith(".cloudflareaccess.com");
  } catch {
    return false;
  }
}

async function manualGet(
  deps: SetupDeps,
  url: URL,
  headers?: Record<string, string>,
): Promise<Response | null> {
  try {
    return await deps.fetch(url, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
}

async function parseJson<T>(
  response: Response | null,
  schema: z.ZodType<T>,
): Promise<T | null> {
  if (!response || response.status !== 200) return null;
  try {
    const parsed = schema.safeParse(await response.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Probe the live MCP OAuth discovery endpoints and unauthenticated `/mcp`
 * Bearer challenge on `instance.publicUrl`.
 *
 * Specifically detects the common clean-machine mistake of placing a
 * Cloudflare Access policy on the API/MCP origin (`workers.dev` or API host),
 * which intercepts MCP OAuth with a 302 login redirect instead of metadata/401.
 */
export async function probeOAuthOnboarding(
  deps: SetupDeps,
  publicUrl: string,
): Promise<OAuthOnboardingCheck | null> {
  const origin = apiOrigin(publicUrl);
  if (!origin) return null;
  const originUrl = new URL(origin);
  const protectedUrl = new URL(
    "/.well-known/oauth-protected-resource/mcp",
    origin,
  );
  const authServerUrl = new URL(
    "/.well-known/oauth-authorization-server",
    origin,
  );
  const mcpUrl = new URL("/mcp", origin);

  const [protectedRes, authServerRes, mcpRes] = await Promise.all([
    manualGet(deps, protectedUrl, { accept: "application/json" }),
    manualGet(deps, authServerUrl, { accept: "application/json" }),
    manualGet(deps, mcpUrl, { accept: "application/json, text/event-stream" }),
  ]);

  const accessIntercepted =
    isAccessRedirect(protectedRes, protectedUrl) ||
    isAccessRedirect(authServerRes, authServerUrl) ||
    isAccessRedirect(mcpRes, mcpUrl);

  const protectedData = await parseJson(protectedRes, protectedResourceSchema);
  let protectedResource = false;
  if (protectedData) {
    try {
      const resourceUrl = new URL(protectedData.resource);
      const originMatches =
        loopbackHost(originUrl.hostname) ||
        resourceUrl.origin.toLowerCase() === originUrl.origin.toLowerCase();
      protectedResource = resourceUrl.pathname === "/mcp" && originMatches;
    } catch {
      protectedResource = false;
    }
  }

  const authServerData = await parseJson(
    authServerRes,
    authorizationServerSchema,
  );
  const authorizationServer = authServerData !== null;

  const wwwAuthenticate = mcpRes?.headers.get("www-authenticate") ?? "";
  const mcpChallenge =
    mcpRes?.status === 401 && /^Bearer\b/i.test(wwwAuthenticate);

  const ok =
    !accessIntercepted &&
    protectedResource &&
    authorizationServer &&
    mcpChallenge;

  let hint: string | undefined;
  if (accessIntercepted) {
    hint = `Cloudflare Access is intercepting the API and MCP origin (${origin}). Remove Cloudflare Access from instance.publicUrl and keep Access only on instance.webUrl.`;
  } else if (!protectedResource || !authorizationServer) {
    hint = `OAuth discovery metadata failed on ${origin}. Confirm instance.publicUrl matches the deployed Worker or server PUBLIC_URL and redeploy.`;
  } else if (!mcpChallenge) {
    hint = `Unauthenticated GET ${origin}/mcp did not return an HTTP 401 Bearer challenge. Confirm no proxy or Cloudflare Access policy intercepts /mcp.`;
  }

  return {
    ok,
    protectedResource,
    authorizationServer,
    mcpChallenge,
    ...(accessIntercepted ? { accessIntercepted: true } : {}),
    ...(hint ? { hint } : {}),
  };
}

/**
 * Probe the live Cloudflare Access deployment on `instance.webUrl`:
 * 1. Signing JWKS reachable on `https://<teamDomain>/cdn-cgi/access/certs`
 * 2. Public Bypass app allows unauthenticated `GET /api/v1/instance`
 * 3. Private Allow app redirects unauthenticated `GET /app/` to `teamDomain`
 * 4. Private Allow app redirects unauthenticated `GET /api/v1/feed/days` to `teamDomain`
 *
 * Requires an actual Cloudflare Access 3xx redirect to `teamDomain` on both
 * `/app/` and `/api/v1/feed/days`: an HTTP 401 means the request bypassed
 * Cloudflare Access and hit LitScout's origin `privateAuth` middleware directly.
 */
export async function probeAccessOnboarding(
  deps: SetupDeps,
  config: LitScoutConfig,
): Promise<AccessLiveCheck | null> {
  const { teamDomain, aud } = config.access;
  const validWebUrl = httpsBrowserOrigin(config.instance.webUrl);
  if (
    !teamDomain ||
    !/\.cloudflareaccess\.com$/i.test(teamDomain) ||
    !aud ||
    !validWebUrl
  ) {
    return null;
  }
  const webOrigin = new URL(validWebUrl).origin;

  const certsUrl = new URL(`https://${teamDomain}/cdn-cgi/access/certs`);
  const instanceUrl = new URL("/api/v1/instance", webOrigin);
  const appUrl = new URL("/app/", webOrigin);
  const privateApiUrl = new URL("/api/v1/feed/days", webOrigin);

  const [certsRes, instanceRes, appRes, apiRes] = await Promise.all([
    manualGet(deps, certsUrl, { accept: "application/json" }),
    manualGet(deps, instanceUrl, { accept: "application/json" }),
    manualGet(deps, appUrl, { accept: "text/html" }),
    manualGet(deps, privateApiUrl, { accept: "application/json" }),
  ]);

  const certs = (await parseJson(certsRes, accessCertsSchema)) !== null;
  const instanceBlocked =
    isAccessRedirect(instanceRes, instanceUrl, teamDomain) ||
    isAccessRedirect(instanceRes, instanceUrl);
  const instanceBypass =
    !instanceBlocked &&
    (await parseJson(instanceRes, instanceEnvelopeSchema)) !== null;

  const appProtected = isAccessRedirect(appRes, appUrl, teamDomain);
  const apiProtected = isAccessRedirect(apiRes, privateApiUrl, teamDomain);

  const ok = certs && instanceBypass && appProtected && apiProtected;
  const hint = accessLiveHint({
    teamDomain,
    webOrigin,
    certs,
    instanceBlocked,
    instanceBypass,
    appProtected,
    appStatus: appRes?.status,
    apiProtected,
    apiStatus: apiRes?.status,
  });

  return {
    ok,
    certs,
    instanceBypass,
    appProtected,
    apiProtected,
    ...(hint ? { hint } : {}),
  };
}

function accessLiveHint(state: {
  teamDomain: string;
  webOrigin: string;
  certs: boolean;
  instanceBlocked: boolean;
  instanceBypass: boolean;
  appProtected: boolean;
  appStatus: number | undefined;
  apiProtected: boolean;
  apiStatus: number | undefined;
}): string | undefined {
  if (!state.certs)
    return `Could not load Cloudflare Access signing keys from https://${state.teamDomain}/cdn-cgi/access/certs. Check access.teamDomain in litscout.config.ts.`;
  if (state.instanceBlocked)
    return `Cloudflare Access is blocking ${state.webOrigin}/api/v1/instance. Add the second Self-hosted Bypass-for-Everyone Access app for HOST/api/v1/instance and HOST/api/v1/public.`;
  if (!state.instanceBypass)
    return `${state.webOrigin}/api/v1/instance did not return HTTP 200 JSON. Check the custom domain route and public Bypass Access app.`;
  if (state.appStatus === 200)
    return `${state.webOrigin}/app/ returned HTTP 200 without Cloudflare Access authentication. Confirm the private Self-hosted Allow app covers HOST/app and HOST/api/v1.`;
  if (state.appStatus === 401)
    return `${state.webOrigin}/app/ reached the Worker directly (HTTP 401) without a Cloudflare Access login redirect to ${state.teamDomain}. Confirm the private Self-hosted Allow app covers HOST/app and HOST/api/v1.`;
  if (!state.appProtected)
    return `${state.webOrigin}/app/ did not redirect unauthenticated requests to Cloudflare Access (${state.teamDomain}). Check the private Allow app hostname and paths.`;
  if (state.apiStatus === 503)
    return `${state.webOrigin}/api/v1/feed/days returned HTTP 503. Redeploy or update the server so ACCESS_TEAM_DOMAIN and ACCESS_AUD match your private Access app.`;
  if (state.apiStatus === 200)
    return `${state.webOrigin}/api/v1/feed/days returned HTTP 200 without authentication. Confirm the private Allow app covers HOST/api/v1 and LOCAL_DEV is disabled.`;
  if (state.apiStatus === 401)
    return `${state.webOrigin}/api/v1/feed/days reached the Worker directly (HTTP 401) without a Cloudflare Access redirect to ${state.teamDomain}. Confirm the private Self-hosted Allow app covers both HOST/app and HOST/api/v1 so browser API calls receive Cf-Access-Jwt-Assertion.`;
  if (!state.apiProtected)
    return `${state.webOrigin}/api/v1/feed/days did not redirect unauthenticated requests to Cloudflare Access (${state.teamDomain}). Check the private Allow app paths.`;
  return undefined;
}

type RemoteEmbeddingsProbe = {
  ok: boolean;
  storedEmbeddings: number | null;
  hint?: string;
};

async function probeRemoteEmbeddingsStatus(
  deps: SetupDeps,
  config: LitScoutConfig,
): Promise<RemoteEmbeddingsProbe> {
  const origin = apiOrigin(config.instance.publicUrl);
  const token = origin
    ? await credential(deps, origin).catch(() => undefined)
    : undefined;
  if (!origin || !token) return { ok: true, storedEmbeddings: null };

  const statusRes = await manualGet(
    deps,
    new URL(`/api/v1${embeddingsStatusPath}`, origin),
    {
      authorization: `Bearer ${token}`,
      accept: "application/json",
    },
  );
  const envelope = await parseJson(
    statusRes,
    z.object({ success: z.literal(true), data: embeddingsStatusSchema }),
  );
  if (!envelope) {
    return {
      ok: false,
      storedEmbeddings: null,
      hint: "Could not read /api/v1/embeddings/status from the LitScout instance. Run migrations and verify the scheduler token.",
    };
  }

  const remote = envelope.data;
  const { model, dimensions, quantization } = config.embeddings;
  if (!remote.enabled) {
    return {
      ok: false,
      storedEmbeddings: remote.embeddedCount,
      hint: "The deployed instance reports embeddings disabled. Redeploy or rerun litscout server init --force after enabling embeddings in litscout.config.ts.",
    };
  }
  if (
    remote.model !== model ||
    remote.dimensions !== dimensions ||
    remote.quantization !== quantization
  ) {
    return {
      ok: false,
      storedEmbeddings: remote.embeddedCount,
      hint: `Deployed embeddings config (${remote.model ?? "none"}/${remote.dimensions ?? "none"}/${remote.quantization ?? "none"}) differs from local config (${model}/${dimensions}/${quantization}). Redeploy or rerun litscout server init --force.`,
    };
  }
  return { ok: true, storedEmbeddings: remote.embeddedCount };
}

/**
 * Validate opt-in scientific embedding configuration and, under `--live`,
 * probe both the embedding provider and `/api/v1/embeddings/status`.
 */
export async function checkEmbeddingsDoctor(
  deps: SetupDeps,
  config: LitScoutConfig,
  runtime: Runtime,
  live: boolean,
): Promise<EmbeddingsDoctorResult | null> {
  if (!config.embeddings.enabled) return null;

  const warnings: string[] = [];
  const { model, dimensions, quantization, baseUrl, apiKeyEnv } =
    config.embeddings;
  const env = deps.env ?? process.env;
  const keyMissing = Boolean(apiKeyEnv && !env[apiKeyEnv]?.trim());

  if (runtime === "cloudflare" && isLoopbackEmbeddingUrl(baseUrl)) {
    warnings.push(
      "embeddings.baseUrl points to a loopback address while runtime is cloudflare; CLI backfill works locally, while Worker-side semantic_search needs a publicly reachable HTTPS endpoint.",
    );
  }

  if (!live) {
    return {
      check: {
        ok: !keyMissing,
        model,
        dimensions,
        quantization,
        ...(keyMissing
          ? {
              hint: `Set the ${apiKeyEnv} environment variable before running embeddings backfill or semantic search.`,
            }
          : {}),
      },
      warnings,
    };
  }

  const provider = createEmbeddingProvider(config.embeddings, {
    env,
    fetchImpl: deps.fetch,
  });
  const [providerHealth, remote] = await Promise.all([
    provider
      ? provider.healthCheck()
      : Promise.resolve({
          ok: false,
          latencyMs: 0,
          error: "Embedding provider is not configured.",
        }),
    probeRemoteEmbeddingsStatus(deps, config),
  ]);

  const ok = !keyMissing && providerHealth.ok && remote.ok;
  const hint = keyMissing
    ? `Set the ${apiKeyEnv} environment variable for embeddings.apiKeyEnv.`
    : !providerHealth.ok
      ? (providerHealth.error ??
        "Embedding provider health check failed. Verify embeddings.baseUrl is running and reachable.")
      : remote.hint;

  return {
    check: {
      ok,
      model,
      dimensions,
      quantization,
      providerReachable: providerHealth.ok,
      storedEmbeddings: remote.storedEmbeddings,
      ...(hint ? { hint } : {}),
    },
    warnings,
  };
}
