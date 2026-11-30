import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { CommerceService, asNetwork } from "./commerce.js";
import { valueNotice } from "./networks.js";
import type { SetarehConfig } from "./config.js";
import { correlationIdFrom, errorMessage, log, withCorrelation } from "./log.js";

const addressSchema = z.object({ address1: z.string().min(3), address2: z.string().optional(), city: z.string().min(2), province: z.string().optional(), country: z.string().min(2), zip: z.string().min(3), firstName: z.string().min(1), lastName: z.string().min(1), phone: z.string().optional() });
const itemSchema = z.object({ variantId: z.string().startsWith("gid://shopify/ProductVariant/"), quantity: z.number().int().min(1).max(20) });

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

/**
 * The operator-side MCP server (stdio). It runs next to the database, so it is not behind agent keys;
 * `merchantId` chooses the store and may be omitted while the instance serves a single one.
 */
export function createMcpServer(commerce: CommerceService, config: SetarehConfig) {
  const server = new McpServer({ name: "setareh", version: "0.3.0" });
  const merchantField = z.string().optional().describe("Id de la tienda (la parte del dominio Shopify antes de .myshopify.com). Opcional si el servicio atiende una sola tienda.");
  const store = (merchantId?: string) => merchantId ?? commerce.defaultMerchantId();
  server.registerTool("search_catalog", {
    title: "Buscar catálogo Shopify", description: "Busca variantes activas de una tienda en Shopify. Esta operación no cobra ni reserva inventario.",
    inputSchema: { merchantId: merchantField, query: z.string().max(120).optional(), limit: z.number().int().min(1).max(25).default(10) },
  }, traced("search_catalog", async ({ merchantId, query = "", limit }) => {
    return result(await commerce.searchCatalog(store(merchantId), query, limit));
  }));
  server.registerTool("check_availability", {
    title: "Comprobar disponibilidad", description: "Reconsulta el inventario Shopify antes de crear una cotización. No reserva stock.",
    inputSchema: { merchantId: merchantField, variantId: z.string().startsWith("gid://shopify/ProductVariant/"), quantity: z.number().int().min(1).max(20).default(1) },
  }, traced("check_availability", async ({ merchantId, variantId, quantity }) => {
    return result(await commerce.checkAvailability(store(merchantId), variantId, quantity));
  }));
  server.registerTool("create_quote", {
    title: "Crear cotización de compra", description: "Fija productos, dirección, total Shopify y monto USDC durante un tiempo limitado. Úsala sólo después de confirmación explícita de la persona.",
    inputSchema: { merchantId: merchantField, items: z.array(itemSchema).min(1).max(10), email: z.string().email(), shippingAddress: addressSchema, userConfirmed: z.literal(true) },
  }, traced("create_quote", async (input) => result(await commerce.createQuote({ ...input, merchantId: store(input.merchantId) }))));
  server.registerTool("pay_and_place_order", {
    title: "Obtener el endpoint pagable de una cotización", description: "Devuelve el endpoint HTTP x402 que debe invocar la wallet del agente. El endpoint responde 402, liquida USDC en la red del quote (testnet: sin valor; pubnet: USDC real) y crea una orden Shopify exactamente una vez.",
    inputSchema: { quoteId: z.string().uuid(), userConfirmed: z.literal(true) },
  }, traced("pay_and_place_order", async ({ quoteId }) => {
    const quote = commerce.getPayableQuote(quoteId);
    const path = `/v1/quotes/${quoteId}/pay-and-place`;
    const endpoint = config.baseUrl ? new URL(path, config.baseUrl).toString() : path;
    return result({ status: "payment_required", quoteId, endpoint, method: "POST", body: { userConfirmed: true }, payment: { network: quote.network, asset: config.stellarAsset, amount: quote.totalUsdc, valueNotice: valueNotice(asNetwork(quote.network)), payTo: commerce.recipientFor(quote), expiresAt: quote.expiresAt }, disclosure: "The agent wallet must call this endpoint with x402. Setareh never receives the wallet private key." });
  }));
  server.registerTool("get_order_status", {
    title: "Consultar orden Setareh", description: "Devuelve el estado de orden Shopify y un resumen seguro del settlement Stellar. Acepta el orderId de Setareh/Shopify o el quoteId si la compra está en revisión manual.",
    inputSchema: { orderId: z.string().min(1) },
  }, traced("get_order_status", async ({ orderId }) => result(commerce.getOrderStatus(orderId))));
  return server;
}
