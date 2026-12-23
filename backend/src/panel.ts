import { randomBytes, randomUUID } from "node:crypto";
import express from "express";
import type { CommerceService } from "./commerce.js";
import type { MerchantRecord, NativeCatalogStatus, NativeVariantRecord } from "./db.js";
import { errorMessage, log } from "./log.js";
import { listNativeOrders, showNativeOrder } from "./native-orders.js";
import { DEFAULT_VARIANT_TITLE, nativeOrderNumber } from "./native-store.js";
import { effectiveCaps } from "./networks.js";
import { IMPORT_LIMITS, TEMPLATE_EXAMPLE, buildPreview, catalogFingerprint, catalogToCsv, parseImportFile, type ImportPreview, type ImportRow } from "./panel-import.js";
import { NEW_PRODUCT_VARIANTS, catalogPage, homePage, importAppliedPage, importPage, loginConfirmPage, loginNeededPage, messagePage, newProductPage, orderPage, ordersPage, previewPage, variantKey, type PageChrome } from "./panel-pages.js";
import { DEFAULT_PANEL_SESSION_LIMITS, PANEL_LOGIN_COOKIE, PANEL_LOGIN_PATH, PANEL_PATH, PANEL_SESSION_COOKIE, cookie, endPanelSession, isLoginNonce, newLoginNonce, parseCookies, peekPanelLink, readPanelSession, redeemPanelLink, sameSecret, startPanelSession, type PanelSession, type PanelSessionLimits } from "./panel-session.js";
import type { PanelVariantInput } from "./panel-types.js";
import { SlidingWindowLimiter, clientKey } from "./rate-limit.js";
import { NATIVE_VARIANT_PREFIX } from "./store-platform.js";

/**
 * The store panel: where the owner of a native store loads the catalog, keeps prices and stock current and
 * reads the orders to ship, in a browser, with no terminal and no operator in between.
 *
 * What a session can and cannot do is decided here:
 *   - It acts on one store, the one its login link was issued for. Every read and write below passes that
 *     store's id to the database; an id of another store's variant, order or import preview is "not found".
 *   - It cannot change where the store's money goes. The payout address and the caps are still set on the
 *     setup page, behind a fresh single-use link (`npm run merchant -- setup-link`): a session that is stolen
 *     or left open on a shared computer cannot redirect payments.
 *   - Every request that changes something must come from one of the panel's own pages (CSRF token bound to
 *     the session, plus the browser's own statement of where the request came from, when it gives one).
 *
 * Nothing in this file logs a token, a session id, a buyer's data or the content of an upload: log lines
 * carry the store's id and what kind of thing happened.
 */

export type PanelOptions = {
  sessionLimits?: PanelSessionLimits;
  /** The home page warns when the catalog was last updated more than this many days ago. */
  staleCatalogDays?: number;
  /** Times one client address may open or redeem login links per hour, right or wrong. */
  loginAttemptsPerHour?: number;
  /** How long a preview can still be confirmed. */
  previewTtlMs?: number;
};

export const DEFAULT_STALE_CATALOG_DAYS = 14;
const DEFAULT_LOGIN_ATTEMPTS_PER_HOUR = 20;
const DEFAULT_PREVIEW_TTL_MS = 30 * 60_000;
const CATALOG_PAGE_SIZE = 100;
const ORDERS_PAGE_SIZE = 30;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Far above any real price or stock; it only stops a pasted phone number or barcode from becoming one. */
const MAX_AMOUNT = 1_000_000_000;

type PanelRequest = any;
type PanelResponse = any;
type Context = { session: PanelSession; merchant: MerchantRecord; chrome: PageChrome };

const text = (value: unknown, max = 500) => (typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, max) : "");

/** A price typed by hand: 12990, $12990 or 12.990 (dots only as thousands separators, so 12.99 is refused, not guessed). */
export function readTypedPrice(value: string): number | undefined {
  const raw = value.replace(/^\$\s*/, "");
  const digits = /^\d+$/.test(raw) ? raw : /^\d{1,3}(\.\d{3})+$/.test(raw) ? raw.replace(/\./g, "") : undefined;
  const amount = digits === undefined ? Number.NaN : Number(digits);
  return amount > 0 && amount <= MAX_AMOUNT ? amount : undefined;
}

function readTypedStock(value: string): number | undefined {
  const amount = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  return amount >= 0 && amount <= MAX_AMOUNT ? amount : undefined;
}

const PRICE_ERROR = "Escribe el precio en pesos, sólo con números y mayor que cero. Por ejemplo: 12990.";
const STOCK_ERROR = "Escribe cuántas unidades tienes (un número entero, 0 o más), o marca «Sin control de stock».";

export function createPanel(service: CommerceService, options: PanelOptions = {}) {
  const db = service.db;
  const limits = options.sessionLimits ?? DEFAULT_PANEL_SESSION_LIMITS;
  const staleAfterDays = options.staleCatalogDays ?? DEFAULT_STALE_CATALOG_DAYS;
  const previewTtlMs = options.previewTtlMs ?? DEFAULT_PREVIEW_TTL_MS;
  const loginAttempts = new SlidingWindowLimiter(options.loginAttemptsPerHour ?? DEFAULT_LOGIN_ATTEMPTS_PER_HOUR, 3_600_000, db, "panel:login");
  const publicHost = (() => { try { return service.config.baseUrl ? new URL(service.config.baseUrl).host : undefined; } catch { return undefined; } })();
  const publicHttps = service.config.baseUrl?.toLowerCase().startsWith("https:") ?? false;

  /** Cookies are Secure everywhere except a service reached on this machine without TLS (development and tests). */
  const secure = (request: PanelRequest) => publicHttps || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(String(request.hostname ?? ""));

  /**
   * Headers of every panel response. Pages hold a store's orders and a buyer's address: never cached, never
   * framed, and they tell no other site where the visitor came from. The policy allows nothing but this
   * response's own inline style and script (by nonce) and forms that post back to the panel.
   */
  const prepare = (response: PanelResponse): PageChrome => {
    const nonce = randomBytes(16).toString("base64");
    response.set({
      "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Cross-Origin-Opener-Policy": "same-origin",
      "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    });
    return { nonce };
  };
  const send = (response: PanelResponse, status: number, page: string) => response.status(status).type("html").send(page);
  const redirect = (response: PanelResponse, location: string) => response.redirect(303, location);

  const setSessionCookie = (request: PanelRequest, response: PanelResponse, sessionId: string, maxAgeSeconds: number) => response.append("Set-Cookie", cookie(PANEL_SESSION_COOKIE, sessionId, { secure: secure(request), maxAgeSeconds }));
  const clearCookie = (request: PanelRequest, response: PanelResponse, name: string, path = PANEL_PATH) => response.append("Set-Cookie", cookie(name, "", { secure: secure(request), maxAgeSeconds: 0, path }));

  /**
   * True when the browser itself says the request was started by another site. Browsers that send neither
   * header, and same-origin forms under `Referrer-Policy: no-referrer` (which send `Origin: null`), are left
   * to the token checks that follow.
   */
  const fromAnotherSite = (request: PanelRequest) => {
    const site = request.get("sec-fetch-site");
    if (site && site !== "same-origin" && site !== "none") return true;
    const origin = request.get("origin");
    if (!origin || origin === "null") return false;
    try { const host = new URL(origin).host; return host !== request.get("host") && host !== publicHost; } catch { return true; }
  };

  /**
   * Starts the session of a store in this browser. Used by the login link and by a native store's setup page.
   * It refuses (and returns false, having done nothing) when the browser says another site sent the request:
   * a page elsewhere must not be able to put someone inside a store of its own choosing.
   */
  const enter = (request: PanelRequest, response: PanelResponse, merchantId: string, how: "link" | "setup"): boolean => {
    if (fromAnotherSite(request)) { log("warn", "panel.login_refused", { merchantId, reason: "request_from_another_site" }); return false; }
    // Whatever session this browser held ends here: the new one never inherits an id that existed before.
    const previous = parseCookies(request.get("cookie")).get(PANEL_SESSION_COOKIE);
    if (previous) endPanelSession(db, previous);
    const started = startPanelSession(db, merchantId, limits);
    setSessionCookie(request, response, started.sessionId, started.maxAgeSeconds);
    request.panelMerchantId = merchantId;
    log("info", "panel.session_started", { merchantId, action: how });
    return true;
  };

  /** The session of this request and its store, or nothing: a store that is gone or is not native has no panel. */
  const contextOf = (request: PanelRequest, chrome: PageChrome): Context | undefined => {
    const session = readPanelSession(db, request.get("cookie"), limits);
    if (!session) return undefined;
    const merchant = db.getMerchant(session.merchantId);
    if (!merchant || merchant.platform !== "native") { endPanelSession(db, session.sessionId); return undefined; }
    request.panelMerchantId = merchant.id;
    return { session, merchant, chrome: { ...chrome, session: { storeName: merchant.name, csrfToken: session.csrfToken, active: "inicio" } } };
  };

  type Handler = (context: Context, request: PanelRequest, response: PanelResponse) => unknown;
  const failed = (request: PanelRequest, response: PanelResponse, chrome: PageChrome, error: unknown) => {
    log("error", "panel.request_failed", { merchantId: request.panelMerchantId, message: errorMessage(error) });
    return send(response, 500, messagePage(chrome, "Algo salió mal", "Ocurrió un error y no se guardó ningún cambio. Vuelve a intentarlo; si sigue pasando, avisa a Setareh.", { href: PANEL_PATH, text: "Volver al inicio" }));
  };

  /** A page of the panel: without a live session the answer is the same redirect whatever was asked for. */
  const page = (handler: Handler) => async (request: PanelRequest, response: PanelResponse) => {
    const chrome = prepare(response);
    try {
      const context = contextOf(request, chrome);
      if (!context) { clearCookie(request, response, PANEL_SESSION_COOKIE); return redirect(response, PANEL_LOGIN_PATH); }
      return await handler(context, request, response);
    } catch (error) { return failed(request, response, chrome, error); }
  };

  /**
   * A request that changes something. In order: a live session (before the body is even read, so nobody
   * without one can make the service parse megabytes), then the body, then proof that one of the panel's own
   * pages sent it.
   */
  const action = (bodyLimit: string, handler: Handler) => {
    const parse = express.urlencoded({ extended: false, limit: bodyLimit, parameterLimit: 200 });
    return (request: PanelRequest, response: PanelResponse, next: (error?: unknown) => void) => {
      const chrome = prepare(response);
      let context: Context | undefined;
      try { context = contextOf(request, chrome); } catch (error) { return failed(request, response, chrome, error); }
      if (!context) { clearCookie(request, response, PANEL_SESSION_COOKIE); return redirect(response, PANEL_LOGIN_PATH); }
      const current = context;
      return parse(request, response, async (parseError?: unknown) => {
        if (parseError) return next(parseError);
        try {
          const sent = typeof request.body?.csrf === "string" ? request.body.csrf : "";
          if (fromAnotherSite(request) || !sent || !sameSecret(sent, current.session.csrfToken)) {
            log("warn", "panel.request_rejected", { merchantId: current.merchant.id, reason: "csrf" });
            return send(response, 403, messagePage(current.chrome, "No se pudo confirmar la acción", "Por seguridad, esta acción sólo se acepta desde una página del panel abierta en esta misma sesión. Vuelve atrás, recarga la página e inténtalo de nuevo.", { href: PANEL_PATH, text: "Volver al inicio" }));
          }
          return await handler(current, request, response);
        } catch (error) { return failed(request, response, chrome, error); }
      });
    };
  };

  const notFound = (context: Context, response: PanelResponse, what = "Esa página no existe en tu panel.") => send(response, 404, messagePage(context.chrome, "No encontrado", what, { href: PANEL_PATH, text: "Volver al inicio" }));
  const variantIdOf = (key: unknown) => (typeof key === "string" && UUID.test(key) ? `${NATIVE_VARIANT_PREFIX}${key.toLowerCase()}` : undefined);
  const pageNumber = (value: unknown) => { const n = Number(value); return Number.isInteger(n) && n >= 1 && n <= 100_000 ? n : 1; };

  function register(app: ReturnType<typeof express>) {
    // ------------------------------------------------------------------------------------ entering
    app.get(PANEL_LOGIN_PATH, (request: PanelRequest, response: PanelResponse) => {
      const chrome = prepare(response);
      try {
        const token = new URL(request.originalUrl, "http://setareh.invalid").searchParams.get("token");
        if (token === null) return contextOf(request, chrome) ? redirect(response, PANEL_PATH) : send(response, 401, loginNeededPage(chrome, "no_session"));
        if (!loginAttempts.allow(clientKey(request))) { response.set("Retry-After", "3600"); return send(response, 429, loginNeededPage(chrome, "rate_limited")); }
        const link = peekPanelLink(db, token);
        const merchant = link ? db.getMerchant(link.merchantId) : undefined;
        // One answer for a link that is malformed, unknown, expired, used, superseded or of a store that is gone.
        if (!merchant || merchant.platform !== "native") return send(response, 410, loginNeededPage(chrome, "bad_link"));
        const nonce = newLoginNonce();
        response.append("Set-Cookie", cookie(PANEL_LOGIN_COOKIE, nonce, { secure: secure(request), maxAgeSeconds: 3600, path: PANEL_LOGIN_PATH }));
        return send(response, 200, loginConfirmPage(chrome, { token: token, nonce, storeName: merchant.name }));
      } catch (error) { return failed(request, response, chrome, error); }
    });

    app.post(PANEL_LOGIN_PATH, express.urlencoded({ extended: false, limit: "4kb" }), (request: PanelRequest, response: PanelResponse) => {
      const chrome = prepare(response);
      try {
        if (!loginAttempts.allow(clientKey(request))) { response.set("Retry-After", "3600"); return send(response, 429, loginNeededPage(chrome, "rate_limited")); }
        const body = (request.body ?? {}) as Record<string, unknown>;
        // The form must have been served to this very browser: its cookie and its hidden field carry the same value.
        const expected = parseCookies(request.get("cookie")).get(PANEL_LOGIN_COOKIE);
        if (fromAnotherSite(request) || !isLoginNonce(expected) || !isLoginNonce(body.entrada) || !sameSecret(expected, body.entrada)) {
          log("warn", "panel.login_refused", { reason: "form_not_from_this_browser" });
          return send(response, 403, messagePage(chrome, "No se pudo entrar", "Abre de nuevo el enlace que te enviaron, en este mismo navegador, y presiona «Entrar al panel». Si el enlace ya no funciona, pide uno nuevo."));
        }
        const redeemed = redeemPanelLink(db, body.token);
        const merchant = redeemed ? db.getMerchant(redeemed.merchantId) : undefined;
        if (!merchant || merchant.platform !== "native") {
          log("warn", "panel.login_refused", { reason: "link_not_redeemable" });
          return send(response, 410, loginNeededPage(chrome, "bad_link"));
        }
        clearCookie(request, response, PANEL_LOGIN_COOKIE, PANEL_LOGIN_PATH);
        enter(request, response, merchant.id, "link");
        // The address bar ends on a clean URL: the spent token is not in it, nor in any Referer after it.
        return redirect(response, PANEL_PATH);
      } catch (error) { return failed(request, response, chrome, error); }
    });

    app.post("/panel/salir", action("4kb", (context, request, response) => {
      endPanelSession(db, context.session.sessionId);
      clearCookie(request, response, PANEL_SESSION_COOKIE);
      log("info", "panel.session_ended", { merchantId: context.merchant.id, action: "logout" });
      return send(response, 200, loginNeededPage({ nonce: context.chrome.nonce }, "closed"));
    }));

    // ---------------------------------------------------------------------------------------- home
    app.get(PANEL_PATH, page((context, request, response) => {
      const { merchant } = context;
      const variants = db.listNativeVariants(merchant.id);
      const active = variants.filter((variant) => variant.status === "active");
      const orders = listNativeOrders(db, merchant).reverse();
      const fulfilments = db.listOrderFulfilments(merchant.id);
      const caps = effectiveCaps(merchant);
      return send(response, 200, homePage(context.chrome, {
        merchant, caps: { maxOrderUsdc: caps.maxOrderUsdc, maxDayUsdc: caps.maxDayUsdc, hardCapped: caps.hardCapped },
        catalog: { products: new Set(active.map((variant) => variant.productId)).size, variants: variants.length, active: active.length, outOfStock: active.filter((variant) => variant.stock === 0 && variant.policy === "DENY").length, state: db.getPanelCatalogState(merchant.id), staleAfterDays },
        orders: orders.slice(0, 5), totalOrders: orders.length, fulfilments,
        pendingOrders: orders.filter((order) => !order.test && fulfilments.get(nativeOrderNumber(order.order) ?? -1)?.status !== "shipped").length,
        welcome: request.query.bienvenida === "1",
      }));
    }));

    // ------------------------------------------------------------------------------------- catalog
    type CatalogFilter = { query: string; showArchived: boolean; filter: string; page: number };
    const filterOf = (source: Record<string, unknown>): CatalogFilter => ({ query: text(source.q, 100), showArchived: source.archivados === "1", filter: source.filtro === "sin-stock" ? "sin-stock" : "", page: pageNumber(source.pagina) });
    const catalogUrl = (filter: CatalogFilter, extra = "") => `/panel/catalogo?q=${encodeURIComponent(filter.query)}${filter.showArchived ? "&archivados=1" : ""}${filter.filter ? `&filtro=${filter.filter}` : ""}&pagina=${filter.page}${extra}`;
    const renderCatalog = (context: Context, filter: CatalogFilter, more: { flash?: string; rejected?: Parameters<typeof catalogPage>[1]["rejected"] } = {}) => {
      const terms = filter.query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
      const rejectedId = more.rejected?.variantId;
      const matching = db.listPanelVariants(context.merchant.id).filter((variant) => {
        // The row being corrected stays on the page whatever the filters say.
        if (variant.id === rejectedId) return true;
        if (variant.status === "archived" && !filter.showArchived) return false;
        if (filter.filter === "sin-stock" && !(variant.status === "active" && variant.stock === 0 && variant.policy === "DENY")) return false;
        const haystack = `${variant.productTitle}\n${variant.title}\n${variant.sku}`.toLocaleLowerCase();
        return terms.every((term) => haystack.includes(term));
      });
      const pages = Math.max(1, Math.ceil(matching.length / CATALOG_PAGE_SIZE));
      const current = Math.min(filter.page, pages);
      return catalogPage(context.chrome, { variants: matching.slice((current - 1) * CATALOG_PAGE_SIZE, current * CATALOG_PAGE_SIZE), total: matching.length, query: filter.query, showArchived: filter.showArchived, filter: filter.filter, page: current, pages, ...more });
    };

    app.get("/panel/catalogo", page((context, request, response) => send(response, 200, renderCatalog(context, filterOf(request.query), { flash: text(request.query.ok, 20) }))));

    app.post("/panel/catalogo/variantes/:key", action("16kb", (context, request, response) => {
      const variantId = variantIdOf(request.params.key);
      const variant = variantId ? db.getNativeVariant(context.merchant.id, variantId) : undefined;
      // Another store's variant and one that never existed are the same answer.
      if (!variant) return notFound(context, response, "Ese producto no está en tu catálogo.");
      const body = request.body as Record<string, unknown>;
      const values = { precio: text(body.precio, 30), stock: text(body.stock, 30), sinControl: body.sinControl === "1", estado: text(body.estado, 20) };
      const priceClp = readTypedPrice(values.precio);
      const stock = values.sinControl ? null : readTypedStock(values.stock);
      const errors: { precio?: string; stock?: string; estado?: string } = {};
      if (priceClp === undefined) errors.precio = PRICE_ERROR;
      if (stock === undefined) errors.stock = STOCK_ERROR;
      if (!["active", "draft", "archived"].includes(values.estado)) errors.estado = "Elige un estado de la lista.";
      const filter = filterOf(body);
      if (Object.keys(errors).length > 0) return send(response, 422, renderCatalog(context, filter, { rejected: { variantId: variant.id, values, errors } }));
      db.updatePanelVariant(context.merchant.id, variant.id, { priceClp: priceClp!, stock: stock!, status: values.estado as NativeCatalogStatus });
      log("info", "panel.catalog_changed", { merchantId: context.merchant.id, action: "variant_updated" });
      return redirect(response, `${catalogUrl(filter, "&ok=guardado")}#v-${variantKey(variant.id)}`);
    }));

    app.post("/panel/catalogo/variantes/:key/quitar", action("16kb", (context, request, response) => {
      const variantId = variantIdOf(request.params.key);
      const outcome = variantId ? db.removePanelVariant(context.merchant.id, variantId) : "not_found";
      if (outcome === "not_found") return notFound(context, response, "Ese producto no está en tu catálogo.");
      log("info", "panel.catalog_changed", { merchantId: context.merchant.id, action: outcome === "deleted" ? "variant_deleted" : "variant_archived" });
      return redirect(response, catalogUrl(filterOf(request.body), `&ok=${outcome === "deleted" ? "eliminado" : "archivado"}`));
    }));

    app.get("/panel/catalogo/nuevo", page((context, _request, response) => send(response, 200, newProductPage(context.chrome, { values: {}, errors: {} }))));

    app.post("/panel/catalogo/nuevo", action("32kb", (context, request, response) => {
      const body = request.body as Record<string, unknown>;
      const values: Record<string, string> = {};
      const errors: Record<string, string> = {};
      const read = (name: string, max = 200) => { const value = text(body[name], max + 1); if (value) values[name] = value; return value; };
      const title = read("nombre");
      if (title.length < 1) errors.nombre = "Escribe el nombre del producto.";
      else if (title.length > 200) errors.nombre = "El nombre puede tener hasta 200 caracteres.";
      const imageText = read("imagen", 2000);
      let imageUrl: string | null = null;
      if (imageText) {
        const parsed = URL.canParse(imageText) ? new URL(imageText) : undefined;
        if (parsed && (parsed.protocol === "https:" || parsed.protocol === "http:")) imageUrl = parsed.toString();
        else errors.imagen = "Escribe una dirección web completa, que empiece con https://.";
      }
      const taken = new Set(db.listNativeVariants(context.merchant.id).map((variant) => variant.sku));
      const typed: Array<{ n: number; name: string; sku: string; priceClp?: number; stock: number | null | undefined; policy: "DENY" | "CONTINUE" }> = [];
      for (let n = 1; n <= NEW_PRODUCT_VARIANTS; n += 1) {
        const [name, price, stockValue, sku] = [read(`v${n}_nombre`), read(`v${n}_precio`, 30), read(`v${n}_stock`, 30), read(`v${n}_sku`, 64)];
        const policy = body[`v${n}_continuar`] === "1" ? "CONTINUE" as const : "DENY" as const;
        if (policy === "CONTINUE") values[`v${n}_continuar`] = "1";
        if (n > 1 && !name && !price && !stockValue && !sku) continue;
        const priceClp = readTypedPrice(price);
        if (priceClp === undefined) errors[`v${n}_precio`] = PRICE_ERROR;
        const stock = stockValue === "" ? null : readTypedStock(stockValue);
        if (stock === undefined) errors[`v${n}_stock`] = "Escribe un número entero, 0 o más, o deja el campo vacío si no controlas el stock.";
        if (name.length > 200) errors[`v${n}_nombre`] = "El nombre puede tener hasta 200 caracteres.";
        if (sku.length > 64) errors[`v${n}_sku`] = "El SKU puede tener hasta 64 caracteres.";
        typed.push({ n, name, sku, priceClp, stock, policy });
      }
      // Two variants of one product need names to tell them apart; a single one may go without.
      if (typed.length > 1) for (const variant of typed) if (!variant.name) errors[`v${variant.n}_nombre`] ??= "Ponle un nombre a cada variante para distinguirlas (por ejemplo la talla o el color).";
      const used = new Set<string>();
      const variants: PanelVariantInput[] = [];
      for (const variant of typed) {
        let sku = variant.sku;
        if (!sku) {
          // Built from the names, in capitals as SKUs usually are; a number is added only if that one is taken.
          const base = `${title} ${variant.name}`.normalize("NFD").replace(/\p{M}/gu, "").toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 56) || "PRODUCTO";
          sku = base;
          for (let suffix = 2; taken.has(sku) || used.has(sku); suffix += 1) sku = `${base}-${suffix}`;
        } else if (used.has(sku)) errors[`v${variant.n}_sku`] ??= "Este SKU está repetido en el formulario: cada variante necesita el suyo.";
        else if (taken.has(sku)) errors[`v${variant.n}_sku`] ??= "Ya tienes un producto con este SKU. Usa otro, o edita ese producto en el catálogo.";
        used.add(sku);
        variants.push({ sku, title: variant.name || DEFAULT_VARIANT_TITLE, priceClp: variant.priceClp ?? 0, stock: variant.stock ?? null, policy: variant.policy, status: "active" });
      }
      if (Object.keys(errors).length > 0) return send(response, 422, newProductPage(context.chrome, { values, errors }));
      const created = db.createPanelProduct(context.merchant.id, { title, imageUrl, variants });
      if (!created.ok) {
        for (const variant of typed) if (created.takenSkus.includes(variant.sku)) errors[`v${variant.n}_sku`] = "Ya tienes un producto con este SKU.";
        return send(response, 422, newProductPage(context.chrome, { values, errors: Object.keys(errors).length > 0 ? errors : { nombre: "No se pudo crear el producto. Inténtalo de nuevo." } }));
      }
      log("info", "panel.catalog_changed", { merchantId: context.merchant.id, action: "product_created", amount: variants.length });
      return redirect(response, `/panel/catalogo?q=${encodeURIComponent(title)}&ok=creado`);
    }));

    const download = (response: PanelResponse, fileName: string, content: string) => response.status(200).set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${fileName}"` }).send(content);
    app.get("/panel/catalogo/plantilla.csv", page((_context, _request, response) => download(response, "plantilla-setareh.csv", TEMPLATE_EXAMPLE)));
    app.get("/panel/catalogo/exportar.csv", page((context, _request, response) => download(response, "catalogo-setareh.csv", catalogToCsv(db.listNativeVariants(context.merchant.id)))));

    // -------------------------------------------------------------------------------------- import
    const hasCatalog = (context: Context) => db.countNativeVariants(context.merchant.id).variants > 0;
    const storePreview = (context: Context, preview: ImportPreview, current: NativeVariantRecord[]) => {
      const id = randomUUID();
      db.savePanelImportPreview({ id, merchantId: context.merchant.id, expiresAt: new Date(Date.now() + previewTtlMs).toISOString(), format: preview.format, fileName: preview.fileName, payloadJson: JSON.stringify(preview), fingerprint: catalogFingerprint(current) });
      return id;
    };

    app.get("/panel/catalogo/importar", page((context, _request, response) => send(response, 200, importPage(context.chrome, { hasCatalog: hasCatalog(context) }))));

    // The limit leaves room for how a form encodes accents and line breaks; the file's own size is checked after.
    app.post("/panel/catalogo/importar", action("8mb", (context, request, response) => {
      const body = request.body as Record<string, unknown>;
      const uploaded = typeof body.contenido === "string" ? body.contenido : "";
      const pasted = typeof body.pegado === "string" ? body.pegado : "";
      const content = uploaded.trim() ? uploaded : pasted;
      const refuse = (message: string, details: string[] = []) => send(response, 422, importPage(context.chrome, { hasCatalog: hasCatalog(context), error: { message, details }, ...(uploaded.trim() || pasted.length > 20_000 ? {} : { pasted }) }));
      if (!content.trim()) return refuse("Elige un archivo o pega su contenido antes de continuar.");
      const parsed = parseImportFile(content);
      if (!parsed.ok) return refuse(parsed.message, parsed.details);
      // The preview and the fingerprint it is bound to come from one and the same read of the catalog.
      const current = db.listNativeVariants(context.merchant.id);
      const id = storePreview(context, buildPreview(parsed, current, uploaded.trim() ? text(body.archivo, 120) : ""), current);
      log("info", "panel.import_previewed", { merchantId: context.merchant.id, amount: parsed.rows.length, reason: parsed.format });
      return redirect(response, `/panel/catalogo/importar/${id}`);
    }));

    const previewOf = (context: Context, id: unknown) => (typeof id === "string" && UUID.test(id) ? db.getPanelImportPreview(context.merchant.id, id) : undefined);
    const expiredPreview = (context: Context, response: PanelResponse) => send(response, 410, messagePage(context.chrome, "La vista previa venció", "Pasó demasiado tiempo desde que subiste el archivo y no se cambió nada. Súbelo de nuevo para revisarlo.", { href: "/panel/catalogo/importar", text: "Subir el archivo de nuevo" }));

    app.get("/panel/catalogo/importar/:id", page((context, request, response) => {
      const stored = previewOf(context, request.params.id);
      if (!stored) return notFound(context, response, "Esa vista previa no existe. Sube el archivo de nuevo.");
      if (stored.appliedAt) return send(response, 200, importAppliedPage(context.chrome, { appliedAt: stored.appliedAt, summary: JSON.parse(stored.summaryJson ?? "{}") }));
      if (new Date(stored.expiresAt).getTime() <= Date.now()) return expiredPreview(context, response);
      return send(response, 200, previewPage(context.chrome, { id: stored.id, preview: JSON.parse(stored.payloadJson) as ImportPreview, expiresAt: stored.expiresAt, stale: request.query.recalculada === "1" }));
    }));

    app.post("/panel/catalogo/importar/:id/confirmar", action("4kb", (context, request, response) => {
      const stored = previewOf(context, request.params.id);
      if (!stored) return notFound(context, response, "Esa vista previa no existe. Sube el archivo de nuevo.");
      const stock = request.body.stock;
      // The choice is never assumed: a form that does not carry it writes nothing.
      if (stock !== "keep" && stock !== "replace") return send(response, 422, messagePage(context.chrome, "Falta una decisión", "Elige qué hacer con el stock antes de confirmar.", { href: `/panel/catalogo/importar/${stored.id}`, text: "Volver a la vista previa" }));
      const applied = db.applyPanelImport(context.merchant.id, stored.id, { stock, pauseMissing: request.body.pausar === "1", fingerprintOf: catalogFingerprint });
      if (applied.ok) {
        log("info", "panel.import_applied", { merchantId: context.merchant.id, amount: applied.created + applied.updated, action: stock, reason: stored.format });
        return redirect(response, `/panel/catalogo/importar/${stored.id}`);
      }
      // Confirmed twice (a double tap, the back button): the first one stands and is shown again.
      if (stored.appliedAt) return redirect(response, `/panel/catalogo/importar/${stored.id}`);
      if (applied.reason === "gone") return expiredPreview(context, response);
      // The catalog is no longer the one the owner reviewed. Nothing is written; the same parsed rows are compared again.
      const old = JSON.parse(stored.payloadJson) as ImportPreview;
      const rows: ImportRow[] = old.rows.map((row, index) => ({ ...row, line: old.items[index].line, notes: old.items[index].notes }));
      const current = db.listNativeVariants(context.merchant.id);
      const id = storePreview(context, buildPreview({ ok: true, format: old.format, rows, errors: old.errors, skipped: old.skipped, presentSkus: old.presentSkus, warnings: old.warnings }, current, old.fileName), current);
      return redirect(response, `/panel/catalogo/importar/${id}?recalculada=1`);
    }));

    app.post("/panel/catalogo/importar/:id/cancelar", action("4kb", (context, request, response) => {
      const stored = previewOf(context, request.params.id);
      if (!stored) return notFound(context, response, "Esa vista previa no existe.");
      db.deletePanelImportPreview(context.merchant.id, stored.id);
      return redirect(response, "/panel/catalogo?ok=cancelado");
    }));

    // -------------------------------------------------------------------------------------- orders
    app.get("/panel/pedidos", page((context, request, response) => {
      const orders = listNativeOrders(db, context.merchant).reverse();
      const pages = Math.max(1, Math.ceil(orders.length / ORDERS_PAGE_SIZE));
      const current = Math.min(pageNumber(request.query.pagina), pages);
      log("info", "panel.orders_read", { merchantId: context.merchant.id, action: "list", amount: orders.length });
      return send(response, 200, ordersPage(context.chrome, { orders: orders.slice((current - 1) * ORDERS_PAGE_SIZE, current * ORDERS_PAGE_SIZE), total: orders.length, page: current, pages, fulfilments: db.listOrderFulfilments(context.merchant.id), flash: text(request.query.ok, 20) }));
    }));

    /** The order with this name in this session's store; undefined for any other, another store's included. */
    const orderOf = (context: Context, name: unknown) => {
      const number = typeof name === "string" ? nativeOrderNumber(name) : undefined;
      if (number === undefined || !db.getNativeDraftByOrderNumber(context.merchant.id, number)?.order) return undefined;
      return { number, order: showNativeOrder(db, context.merchant, String(name)) };
    };

    app.get("/panel/pedidos/:name", page((context, request, response) => {
      const found = orderOf(context, request.params.name);
      if (!found) return notFound(context, response, "Ese pedido no existe en tu tienda.");
      log("info", "panel.orders_read", { merchantId: context.merchant.id, action: "show", amount: 1 });
      return send(response, 200, orderPage(context.chrome, { order: found.order, fulfilment: db.listOrderFulfilments(context.merchant.id).get(found.number), flash: text(request.query.ok, 20) }));
    }));

    app.post("/panel/pedidos/:name/despacho", action("8kb", (context, request, response) => {
      const found = orderOf(context, request.params.name);
      if (!found) return notFound(context, response, "Ese pedido no existe en tu tienda.");
      const fulfilment = db.listOrderFulfilments(context.merchant.id).get(found.number);
      const refuse = (status: number, error: string) => send(response, status, orderPage(context.chrome, { order: found.order, fulfilment, error }));
      // A test order was paid with USDC that has no value: marking it shipped would say something left the store.
      if (found.order.test) return refuse(409, "Este es un pedido de prueba: no se despacha ni se marca.");
      const status = request.body.estado;
      if (status !== "shipped" && status !== "pending") return refuse(422, "No se reconoció la acción. Vuelve a intentarlo.");
      const note = typeof request.body.nota === "string" ? request.body.nota.trim().replace(/\s+/g, " ") : "";
      if (note.length > 200) return refuse(422, "La nota de seguimiento puede tener hasta 200 caracteres.");
      if (!db.setOrderFulfilment(context.merchant.id, found.number, status, status === "shipped" ? note : "")) return notFound(context, response, "Ese pedido no existe en tu tienda.");
      log("info", "panel.order_fulfilment", { merchantId: context.merchant.id, status });
      return redirect(response, `/panel/pedidos/${found.order.order.replace("#", "")}?ok=${status === "shipped" ? "despachado" : "pendiente"}`);
    }));

    // Anything else under /panel: the same redirect without a session, a plain "not found" with one.
    app.use(PANEL_PATH, page((context, _request, response) => notFound(context, response)));

    // A body the parser refused (too large, malformed) is answered as a page, not as the API's JSON.
    app.use(PANEL_PATH, (error: unknown, request: PanelRequest, response: PanelResponse, next: (error?: unknown) => void) => {
      if (response.headersSent) return next(error);
      const chrome = prepare(response);
      const tooLarge = (error as { type?: string } | undefined)?.type === "entity.too.large";
      if (!tooLarge) log("warn", "panel.request_rejected", { merchantId: request.panelMerchantId, reason: "unreadable_body" });
      return send(response, tooLarge ? 413 : 400, messagePage(chrome, tooLarge ? "El archivo es demasiado grande" : "No se pudo leer lo que enviaste", tooLarge ? `El máximo es ${Math.round(IMPORT_LIMITS.maxBytes / 1_000_000)} MB. Exporta menos productos a la vez, o sin las descripciones largas.` : "Vuelve atrás e inténtalo de nuevo.", { href: PANEL_PATH, text: "Volver al inicio" }));
    });
  }

  return { register, enter };
}

export type Panel = ReturnType<typeof createPanel>;
