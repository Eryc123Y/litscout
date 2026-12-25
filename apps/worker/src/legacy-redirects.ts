/**
 * Hono middleware and root query handler for legacy Daily arXiv redirects.
 *
 * Delegates pure path, hostname, and query parsing to
 * `@litscout/pipeline/legacy-redirects` and resolves the newest published day
 * from D1 when serving legacy `/?json=...` script requests on public feeds.
 */

import type { Context, MiddlewareHandler } from "hono";
import {
  parseLegacyJsonQuery,
  resolveLegacyPathRedirect,
} from "@litscout/pipeline/legacy-redirects";
import type { WorkerBindings } from "./api-auth";
import type { AppEnv } from "./env";

function configuredRedirectHosts(env: AppEnv): string[] {
  if (!env.REDIRECT_HOSTS) return [];
  return env.REDIRECT_HOSTS.split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Redirect opt-in retired browser hostnames (to `WEB_URL`) and legacy static
 * HTML routes (`/index.html`, `/statistic.html`, `/daily-arXiv-ai-enhanced/*`)
 * before private `/app/*` Access checks run.
 *
 * API (`/api/v1/*`) and `/health` probes bypass hostname redirection so CLI
 * `redirect: "error"` callers and health monitors are never redirected.
 */
export const legacyRedirectsMiddleware: MiddlewareHandler<
  WorkerBindings
> = async (c, next) => {
  if (!["GET", "HEAD"].includes(c.req.method)) return next();
  const path = c.req.path;
  if (path === "/health" || path.startsWith("/api/v1/")) return next();

  const decision = resolveLegacyPathRedirect(new URL(c.req.url), {
    webUrl: c.env.WEB_URL,
    redirectHosts: configuredRedirectHosts(c.env),
    enabled: c.env.LEGACY_REDIRECTS !== "false",
  });
  if (decision) return c.redirect(decision.location, decision.status);
  return next();
};

/**
 * Resolve the target `/api/v1/public/days/...` path for legacy script JSON
 * requests (`/?json=cs.CV&keywords=a,b&author=x`) on public-feed instances.
 * Returns `null` when the request is not a legacy JSON query, when legacy
 * redirects are disabled, or when the instance feed is private.
 */
export async function legacyRootJsonTarget(
  c: Context<WorkerBindings>,
): Promise<string | null> {
  if (c.env.LEGACY_REDIRECTS === "false" || c.env.PUBLIC_FEED !== "true")
    return null;

  const parsed = parseLegacyJsonQuery(new URL(c.req.url).searchParams);
  if (!parsed) return null;

  const newest = c.env.DB
    ? await c.env.DB.prepare(
        "SELECT day FROM feed_days WHERE status NOT IN ('pending','empty') ORDER BY day DESC LIMIT 1",
      ).first<string>("day")
    : null;
  if (!newest) return "/api/v1/public/days";

  return `/api/v1/public/days/${newest}${
    parsed.keyword ? `?${new URLSearchParams({ q: parsed.keyword })}` : ""
  }`;
}
