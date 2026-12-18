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

/** The only error causes that reach logs or clients; raw text never does. */
export type ErrorClass =
  | "IDENTITY_CONFLICT"
  | "VALIDATION_ERROR"
  | "SQLITE_ERROR"
  | "NETWORK_ERROR"
  | "UNKNOWN_ERROR";

/**
 * Sort an error into a fixed class. Names and messages are only matched, never
 * copied: a message can carry queries, titles, tokens or connection strings.
 */
export function classifyError(error: unknown): ErrorClass {
  const e = error instanceof Error ? error : undefined;
  if (e?.message === "IDENTITY_CONFLICT") return "IDENTITY_CONFLICT";
  if (e?.name === "ZodError") return "VALIDATION_ERROR";
  const text = `${e?.name ?? ""} ${e?.message ?? ""}`;
  if (/SQLITE|D1_ERROR|Failed query|no such (column|table)/i.test(text))
    return "SQLITE_ERROR";
  if (/fetch failed|network|timed? ?out|ECONN|ENOTFOUND/i.test(text))
    return "NETWORK_ERROR";
  return "UNKNOWN_ERROR";
}

/** Fixed client text for a metadata update that failed after the paper was kept. */
export function metadataWarning(cause: ErrorClass): string {
  return `The paper was saved, but its metadata could not be updated (step upsert_resolved_paper, ${cause}).`;
}

/**
 * Only an internal paper ID or a plain numeric arXiv ID may be logged. A DOI
 * suffix is free text, so it becomes a fixed marker; anything else is dropped.
 */
export function paperRef(query: string | undefined): string | undefined {
  if (!query) return undefined;
  if (/^pap_[0-9A-Za-z]+$/.test(query)) return query;
  if (/^(?:arXiv:)?\d{4}\.\d{4,5}(?:v\d+)?$/.test(query)) return query;
  return /^10\.\d{4,9}\//.test(query) ? "doi:redacted" : undefined;
}

/** MCP tool failures reach the agent as one generic string; keep the class here. */
export function logToolError(
  tool: string,
  step: string,
  error: unknown,
  ref?: string,
): void {
  logger.error("Tool failed", { tool, step, class: classifyError(error), ref });
}

/** A write that failed but did not stop the request. Returns the class. */
export function logToolWarning(
  tool: string,
  step: string,
  error: unknown,
  ref?: string,
): ErrorClass {
  const cause = classifyError(error);
  logger.warn("Tool step failed", { tool, step, class: cause, ref });
  return cause;
}
