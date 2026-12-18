import { createLogger } from "@litscout/core";
const logger = createLogger("warn", (entry) =>
  console.warn(JSON.stringify(entry)),
);
/** Log configuration field names/reasons only, never environment values or requests. */
export function unavailable(reason: string): Response {
  logger.error("Service unavailable", { reason });
  return Response.json(
    {
      success: false,
      error: { code: "UNAVAILABLE", message: "Service unavailable" },
    },
    { status: 503 },
  );
}

/** Pick only the approved error fields, never the request object or error stack. */
export function logRequestError(error: Error, path: string): void {
  logger.error("Request failed", {
    name: error.name,
    message: error.message,
    path,
  });
}

/** A bare paper identifier is safe to log; URLs, titles and free text are not. */
export function paperRef(query: string | undefined): string | undefined {
  return query &&
    /^(pap_[0-9A-Za-z]{1,40}|\d{4}\.\d{4,5}(v\d+)?|10\.\d{4,9}\/[^\s?#]{1,120})$/i.test(
      query,
    )
    ? query
    : undefined;
}

function errorFields(error: unknown) {
  const e = error instanceof Error ? error : undefined;
  return {
    name: e?.name ?? typeof error,
    message: (e?.message ?? "").slice(0, 500),
  };
}

/** MCP tool failures reach the agent as one generic string; keep the cause here. */
export function logToolError(tool: string, error: unknown, ref?: string): void {
  logger.error("Tool failed", { tool, ...errorFields(error), ref });
}

/** A write that failed but did not stop the request. */
export function logToolWarning(
  tool: string,
  step: string,
  error: unknown,
  ref?: string,
): void {
  logger.warn("Tool step failed", { tool, step, ...errorFields(error), ref });
}
