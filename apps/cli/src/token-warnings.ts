import { z } from "zod";
import type { SetupDeps } from "./command-types";
import { executeD1, resolveDatabaseId } from "./d1-runtime";
const tokensSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    created_at: z.iso.datetime(),
    expires_at: z.iso.datetime().nullable(),
    revoked_at: z.iso.datetime().nullable().optional(),
  }),
);
export function tokenWarnings(input: unknown, now = Date.now()) {
  const tokens = tokensSchema.parse(input).filter((t) => !t.revoked_at);
  const day = 86400000;
  return tokens.flatMap((t) =>
    t.expires_at
      ? Date.parse(t.expires_at) > now &&
        Date.parse(t.expires_at) <= now + 14 * day
        ? [`Token ${t.id} expires within 14 days`]
        : []
      : now - Date.parse(t.created_at) > 180 * day
        ? [`Token ${t.id} has no expiry and is older than 180 days`]
        : [],
  );
}
export async function inspectTokens(deps: SetupDeps, name: string) {
  try {
    const databaseId = await resolveDatabaseId(deps, `${name}-db`);
    if (!databaseId)
      return { checked: false, warnings: ["Token expiry checks unavailable"] };
    const response = await executeD1(
      deps,
      databaseId,
      "SELECT id,name,created_at,expires_at,revoked_at FROM api_tokens",
    );
    return {
      checked: true,
      warnings: tokenWarnings(response.flatMap((r) => r.results)),
    };
  } catch {
    return { checked: false, warnings: ["Token expiry checks unavailable"] };
  }
}
