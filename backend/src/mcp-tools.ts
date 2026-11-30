import { correlationIdFrom, errorMessage, log, withCorrelation } from "./log.js";

/**
 * Helpers shared by the operator MCP server (`mcp.ts`) and the buyer agent (`agent-mcp.ts`). They
 * live apart from `mcp.ts` so the published buyer package does not pull in the commerce service.
 */

export function result(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }], structuredContent: value as Record<string, unknown> };
}

/** Runs one tool call under its own correlation ID and logs its outcome (never its arguments). */
export function traced<A extends unknown[], R>(tool: string, handler: (...args: A) => Promise<R>) {
  return (...args: A) => withCorrelation(correlationIdFrom(undefined), async () => {
    const startedAt = performance.now();
    try {
      const value = await handler(...args);
      log("info", "mcp.tool", { tool, outcome: "ok", durationMs: Math.round(performance.now() - startedAt) });
      return value;
    } catch (error) {
      log("warn", "mcp.tool", { tool, outcome: "error", durationMs: Math.round(performance.now() - startedAt), message: errorMessage(error) });
      throw error;
    }
  });
}
