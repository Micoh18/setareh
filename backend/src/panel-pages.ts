import type { MerchantRecord, NativeCatalogStatus } from "./db.js";
import type { NativeOrderDetail, NativeOrderSummary } from "./native-orders.js";
import { PUBNET } from "./networks.js";
import { IMPORT_FORMAT_NAMES, IMPORT_LIMITS, STATUS_NAMES, formatClp, stockText, variantName, type ImportIssue, type ImportPreview, type PreviewItem } from "./panel-import.js";
import type { OrderFulfilment, PanelCatalogState, PanelVariantRecord } from "./panel-types.js";

/**
 * The pages of the store panel: plain HTML written on the server, in Spanish, for someone who runs a small
 * store from a phone. No framework and nothing loaded from anywhere else. One stylesheet and, on the import
 * page only, one short script, both inline under the nonce of the response's Content-Security-Policy.
 *
 * Every value that reaches a page goes through the `html` template below, which escapes whatever is
 * interpolated unless it is itself the result of another `html` template. There is no other way to build
 * markup in this file, so an owner's product name or a buyer's address cannot become markup by omission.
 */

class Markup { constructor(readonly value: string) {} }
type Part = Markup | string | number | null | undefined | false | Part[];

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function render(part: Part): string {
  if (part instanceof Markup) return part.value;
  if (Array.isArray(part)) return part.map(render).join("");
  if (part === null || part === undefined || part === false) return "";
  return escapeHtml(String(part));
}

function html(strings: TemplateStringsArray, ...parts: Part[]): Markup {
  return new Markup(strings.reduce((out, chunk, index) => out + chunk + (index < parts.length ? render(parts[index]) : ""), ""));
}

const STYLE = `
*{box-sizing:border-box}
body{font-family:system-ui,sans-serif;max-width:60rem;margin:0 auto;padding:0 1rem 4rem;line-height:1.5;color:#1f1b16;background:#fff}
body.narrow{max-width:34rem;margin-top:3rem}
h1{font-size:1.4rem;margin:1.4rem 0 .6rem}
h2{font-size:1.1rem;margin:1.8rem 0 .5rem}
a{color:#8f3f1c}
a:focus-visible,button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible,summary:focus-visible{outline:3px solid #1f6feb;outline-offset:2px}
.top{display:flex;flex-wrap:wrap;align-items:center;gap:.4rem 1rem;padding:.8rem 0;border-bottom:1px solid #d9c9a8}
.top strong{margin-right:auto}
.top nav{display:flex;flex-wrap:wrap;gap:.2rem .9rem}
.top nav a{padding:.3rem 0;text-decoration:none;font-weight:600}
.top nav a[aria-current]{color:#1f1b16;border-bottom:3px solid #b4532a}
.muted{color:#5c5348;font-size:.9rem}
.note,.warn,.ok,.bad{border-radius:6px;padding:.8rem 1rem;margin:1rem 0}
.note{border:1px solid #d9c9a8;background:#fbf6ec}
.warn{border:1px solid #b98900;background:#fff6d6}
.ok{border:1px solid #2e7d32;background:#edf7ee}
.bad{border:1px solid #b3261e;background:#fdeceb}
.test{display:inline-block;background:#1f1b16;color:#fff;font-weight:700;font-size:.8rem;padding:.15rem .5rem;border-radius:4px;letter-spacing:.02em}
.pill{display:inline-block;font-size:.8rem;font-weight:600;padding:.1rem .5rem;border-radius:999px;border:1px solid #8a7f72}
.pill.on{border-color:#2e7d32;color:#1e5a22;background:#edf7ee}
.pill.off{border-color:#8a7f72;color:#5c5348;background:#f3efe9}
dl.facts{display:grid;grid-template-columns:minmax(9rem,auto) 1fr;gap:.35rem 1rem;margin:.6rem 0}
dl.facts dt{color:#5c5348}
dl.facts dd{margin:0;overflow-wrap:anywhere}
label{display:block;font-weight:600;margin-top:1rem}
label.inline{display:flex;gap:.5rem;align-items:flex-start;font-weight:400;margin-top:.5rem}
label.inline input{margin-top:.3rem}
.help{font-size:.9rem;color:#5c5348}
input[type=text],input[type=search],input[type=url],select,textarea{width:100%;padding:.55rem;margin-top:.3rem;font:inherit;border:1px solid #8a7f72;border-radius:6px;background:#fff;color:inherit}
input.invalid{border-color:#b3261e}
.error{color:#b3261e;font-size:.9rem;margin-top:.25rem}
button,.button{display:inline-block;padding:.6rem 1.1rem;font:inherit;font-weight:600;color:#fff;background:#b4532a;border:0;border-radius:6px;cursor:pointer;text-decoration:none}
button.quiet,.button.quiet{color:#1f1b16;background:#fff;border:1px solid #8a7f72}
button.link{background:none;color:#8f3f1c;padding:0;font-weight:600;text-decoration:underline}
.actions{display:flex;flex-wrap:wrap;gap:.6rem;align-items:center;margin:1rem 0}
table{width:100%;border-collapse:collapse;margin:.6rem 0}
th,td{text-align:left;padding:.5rem .5rem;border-bottom:1px solid #e6ddcf;vertical-align:top}
th{font-size:.85rem;color:#5c5348;font-weight:600}
tr.product td{background:#fbf6ec;font-weight:600}
td input[type=text]{margin-top:0;min-width:5.5rem}
td select{margin-top:0}
.from{color:#5c5348;text-decoration:line-through}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
fieldset{border:1px solid #d9c9a8;border-radius:6px;margin:1.2rem 0 0;padding:.4rem 1rem 1rem}
legend{font-weight:600;padding:0 .4rem}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(11rem,1fr));gap:0 1rem}
details{margin:.6rem 0}
summary{cursor:pointer;font-weight:600}
textarea{min-height:9rem;font-family:ui-monospace,monospace;font-size:.85rem}
ul.plain{padding-left:1.1rem;margin:.4rem 0}
@media (max-width:44rem){
  table.stack thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
  table.stack tr{display:block;border-bottom:1px solid #d9c9a8;padding:.5rem 0}
  table.stack td{display:block;border:0;padding:.2rem 0}
  table.stack td[data-label]::before{content:attr(data-label) ": ";color:#5c5348;font-size:.85rem}
  dl.facts{grid-template-columns:1fr}
  dl.facts dd{margin-bottom:.4rem}
}
`;

export type PageChrome = {
  /** The Content-Security-Policy nonce of this response; the inline style and script carry it. */
  nonce: string;
  /** Present on pages inside a session: the store whose panel this is and the token its forms post. */
  session?: { storeName: string; csrfToken: string; active: "inicio" | "catalogo" | "pedidos" };
};

function page(chrome: PageChrome, title: string, body: Markup, script?: string): string {
  const session = chrome.session;
  const link = (href: string, key: string, text: string) => html`<a href="${href}"${session?.active === key ? new Markup(' aria-current="page"') : ""}>${text}</a>`;
  const top = session ? html`
    <header class="top">
      <strong>${session.storeName}</strong>
      <nav aria-label="Secciones del panel">${link("/panel", "inicio", "Inicio")}${link("/panel/catalogo", "catalogo", "Catálogo")}${link("/panel/pedidos", "pedidos", "Pedidos")}</nav>
      <form method="post" action="/panel/salir"><input type="hidden" name="csrf" value="${session.csrfToken}"><button class="link" type="submit">Cerrar sesión</button></form>
    </header>` : "";
  return html`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${title}${session ? ` · ${session.storeName}` : ""}</title><style nonce="${chrome.nonce}">${new Markup(STYLE)}</style></head><body${session ? "" : new Markup(' class="narrow"')}>${top}<main><h1>${title}</h1>${body}</main>${script ? html`<script nonce="${chrome.nonce}">${new Markup(script)}</script>` : ""}</body></html>`.value;
}

const csrfField = (chrome: PageChrome) => html`<input type="hidden" name="csrf" value="${chrome.session?.csrfToken ?? ""}">`;

/** Dates as someone in Chile reads them; the service itself keeps UTC. */
export function formatDate(iso: string | null | undefined, withTime = true) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("es-CL", { timeZone: "America/Santiago", dateStyle: "medium", ...(withTime ? { timeStyle: "short" } : {}) }).format(date);
  } catch {
    return date.toISOString().slice(0, withTime ? 16 : 10).replace("T", " ");
  }
}

export function daysSince(iso: string, now = Date.now()) {
  return Math.max(0, Math.floor((now - new Date(iso).getTime()) / (24 * 60 * 60_000)));
}

const agoText = (days: number) => (days === 0 ? "hoy" : days === 1 ? "ayer" : `hace ${days} días`);
const shortAddress = (address: string) => (address ? `${address.slice(0, 6)}…${address.slice(-6)}` : "");
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
/** The part of a variant id that goes in a path; the prefix is the same for every native variant. */
export const variantKey = (variantId: string) => variantId.slice(variantId.lastIndexOf("/") + 1);

// ------------------------------------------------------------------------------------------- entering

/** What a valid link shows: one button. The link itself opens nothing, so a preview or a scanner cannot spend it. */
export function loginConfirmPage(chrome: PageChrome, input: { token: string; nonce: string; storeName: string }) {
  return page(chrome, "Entrar al panel de tu tienda", html`
    <p>Este enlace abre el panel de <strong>${input.storeName}</strong>. Sirve una sola vez: al entrar, deja de funcionar.</p>
    <form method="post" action="/panel/entrar">
      <input type="hidden" name="token" value="${input.token}"><input type="hidden" name="entrada" value="${input.nonce}">
      <button type="submit">Entrar al panel</button>
    </form>
    <p class="muted">Ábrelo sólo en tu propio teléfono o computador. No reenvíes este enlace a nadie.</p>`);
}

/** One page for every way of not being let in, so a link that never existed looks like one that expired. */
export function loginNeededPage(chrome: PageChrome, reason: "no_session" | "bad_link" | "closed" | "rate_limited") {
  const lead = reason === "bad_link" ? "Este enlace no es válido, ya se usó o venció. Cada enlace sirve una sola vez y por poco tiempo."
    : reason === "closed" ? "Cerraste la sesión del panel."
      : reason === "rate_limited" ? "Se intentó entrar demasiadas veces desde esta conexión. Espera una hora y vuelve a intentarlo."
        : "Para entrar al panel necesitas un enlace de acceso, o tu sesión anterior ya terminó.";
  return page(chrome, reason === "closed" ? "Sesión cerrada" : "Necesitas un enlace para entrar", html`
    <p>${lead}</p>
    <p>Para obtener un enlace nuevo, pídeselo a la persona de Setareh con la que trabajas. El enlace se entrega sólo a quien administra la tienda.</p>`);
}

export function messagePage(chrome: PageChrome, title: string, message: string, back?: { href: string; text: string }) {
  return page(chrome, title, html`<p>${message}</p>${back ? html`<p><a href="${back.href}">${back.text}</a></p>` : ""}`);
}

// ----------------------------------------------------------------------------------------------- home

const STORE_STATUS: Record<MerchantRecord["status"], { text: string; detail: string; on: boolean }> = {
  active: { text: "Activa", detail: "Los agentes pueden comprar en tu tienda.", on: true },
  pending_setup: { text: "Falta configurar", detail: "Todavía no recibe compras: falta la cuenta de pagos y los topes.", on: false },
  disabled: { text: "Desactivada", detail: "No recibe compras nuevas. Escribe a Setareh para reactivarla.", on: false },
};

const fulfilmentPill = (order: { test: boolean }, fulfilment: OrderFulfilment | undefined) => (order.test
  ? html`<span class="test">PRUEBA · NO DESPACHAR</span>`
  : fulfilment?.status === "shipped" ? html`<span class="pill on">Despachado</span>` : html`<span class="pill off">Pendiente</span>`);

function ordersTable(orders: NativeOrderSummary[], fulfilments: Map<number, OrderFulfilment>) {
  return html`<table class="stack"><thead><tr><th>Pedido</th><th>Fecha</th><th>Productos</th><th>Total</th><th>Despacho</th></tr></thead><tbody>${orders.map((order) => {
    const number = Number(order.order.replace(/\D/g, ""));
    const units = order.items.reduce((sum, item) => sum + item.quantity, 0);
    return html`<tr>
      <td data-label="Pedido"><a href="/panel/pedidos/${order.order.replace("#", "")}">${order.order}</a></td>
      <td data-label="Fecha">${formatDate(order.date)}</td>
      <td data-label="Productos">${plural(units, "unidad", "unidades")}: ${order.items.map((item) => item.title).join(", ")}</td>
      <td data-label="Total">${formatClp(order.totalClp)}</td>
      <td data-label="Despacho">${fulfilmentPill(order, fulfilments.get(number))}</td>
    </tr>`;
  })}</tbody></table>`;
}

export type HomeView = {
  merchant: MerchantRecord; caps: { maxOrderUsdc: number | null; maxDayUsdc: number | null; hardCapped?: boolean };
  catalog: { products: number; variants: number; active: number; outOfStock: number; state: PanelCatalogState; staleAfterDays: number };
  orders: NativeOrderSummary[]; totalOrders: number; pendingOrders: number; fulfilments: Map<number, OrderFulfilment>;
  welcome: boolean; now?: number;
};

export function homePage(chrome: PageChrome, view: HomeView) {
  const { merchant, catalog } = view;
  const status = STORE_STATUS[merchant.status];
  const real = merchant.network === PUBNET;
  const days = catalog.state ? daysSince(catalog.state.updatedAt, view.now) : undefined;
  const stale = days !== undefined && days > catalog.staleAfterDays;
  const how = catalog.state?.source === "import" ? "con un archivo" : catalog.state?.source === "edit" ? "a mano" : "al cargarlo";
  return page(chrome, "Tu tienda", html`
    ${view.welcome ? html`<div class="ok" role="status"><strong>Tu tienda quedó activa.</strong> Este es tu panel: aquí cargas tus productos y ves los pedidos que llegan.</div>` : ""}
    ${real ? "" : html`<div class="note" role="note"><strong>Tu tienda está en modo de pruebas (testnet).</strong> Los pagos que recibas aquí no son dinero real y los pedidos de prueba no se despachan.</div>`}
    ${catalog.variants === 0 ? html`<div class="warn" role="status"><strong>Tu catálogo está vacío.</strong> Nadie puede comprarte hasta que cargues productos. <a href="/panel/catalogo/importar">Importa el archivo de tu tienda actual</a> o <a href="/panel/catalogo/nuevo">agrega un producto a mano</a>.</div>` : ""}
    ${stale ? html`<div class="warn" role="status"><strong>Tu catálogo no se actualiza ${agoText(days!)}.</strong> Si cambiaron tus precios o tu stock en tu otra tienda, los agentes siguen viendo los datos antiguos. <a href="/panel/catalogo/importar">Actualízalo con un archivo nuevo</a> o <a href="/panel/catalogo">revísalo a mano</a>.</div>` : ""}
    <h2>Estado</h2>
    <dl class="facts">
      <dt>Tienda</dt><dd>${merchant.name}</dd>
      <dt>Estado</dt><dd><span class="pill ${status.on ? "on" : "off"}">${status.text}</span> ${status.detail}</dd>
      <dt>Pagos</dt><dd>${real ? html`<strong>Dinero real</strong> (red principal de Stellar, USDC)` : html`<strong>Pruebas (testnet)</strong>: USDC de prueba, sin valor`}</dd>
      <dt>Cuenta que recibe los pagos</dt><dd>${merchant.stellarRecipient ? html`<code>${shortAddress(merchant.stellarRecipient)}</code>` : "Sin definir"}<div class="help">Por seguridad, esta cuenta no se cambia desde el panel: pide a Setareh un enlace de configuración nuevo.</div></dd>
      <dt>Tope por pedido</dt><dd>${view.caps.maxOrderUsdc === null ? "Sin definir" : `${view.caps.maxOrderUsdc} USDC`}</dd>
      <dt>Tope por día</dt><dd>${view.caps.maxDayUsdc === null ? "Sin definir" : `${view.caps.maxDayUsdc} USDC`}${view.caps.hardCapped ? " (límite de Setareh para dinero real)" : ""}</dd>
    </dl>
    <h2>Catálogo</h2>
    <dl class="facts">
      <dt>Productos activos</dt><dd>${plural(catalog.products, "producto", "productos")} (${plural(catalog.active, "variante a la venta", "variantes a la venta")} de ${catalog.variants})</dd>
      ${catalog.outOfStock > 0 ? html`<dt>Sin stock</dt><dd>${plural(catalog.outOfStock, "variante activa está", "variantes activas están")} en 0 y no se puede${catalog.outOfStock === 1 ? "" : "n"} comprar. <a href="/panel/catalogo?q=&amp;filtro=sin-stock">Verlas</a></dd>` : ""}
      <dt>Última actualización</dt><dd>${catalog.state ? `${formatDate(catalog.state.updatedAt)} (${agoText(days!)}, ${how})` : "Nunca"}</dd>
    </dl>
    <div class="actions"><a class="button" href="/panel/catalogo/importar">Actualizar con un archivo</a><a class="button quiet" href="/panel/catalogo">Ver y editar el catálogo</a></div>
    <h2>Últimos pedidos pagados</h2>
    ${view.orders.length === 0 ? html`<p class="muted">Todavía no tienes pedidos. Cuando un agente compre y el pago se confirme, el pedido aparece aquí.</p>` : html`
      ${view.pendingOrders > 0 ? html`<p><strong>${plural(view.pendingOrders, "pedido pendiente", "pedidos pendientes")} de despacho.</strong></p>` : ""}
      ${ordersTable(view.orders, view.fulfilments)}
      <p><a href="/panel/pedidos">${view.totalOrders === 1 ? "Ver el pedido" : `Ver los ${view.totalOrders} pedidos`}</a></p>`}`);
}

// -------------------------------------------------------------------------------------------- catalog

const FLASH: Record<string, string> = {
  guardado: "Cambios guardados.",
  creado: "Producto agregado al catálogo.",
  eliminado: "La variante se quitó del catálogo.",
  archivado: "Esa variante ya tiene pedidos, así que no se borró: quedó archivada y nadie puede comprarla.",
  despachado: "Pedido marcado como despachado.",
  pendiente: "Pedido marcado como pendiente.",
  cancelado: "Importación cancelada: no se cambió nada.",
};

const flash = (key: string | undefined) => (key && FLASH[key] ? html`<div class="ok" role="status">${FLASH[key]}</div>` : "");

export type CatalogView = {
  variants: PanelVariantRecord[]; total: number; query: string; showArchived: boolean; filter: string; page: number; pages: number; flash?: string;
  /** The row whose save was refused, with what was typed and why. */
  rejected?: { variantId: string; values: { precio: string; stock: string; sinControl: boolean; estado: string }; errors: { precio?: string; stock?: string; estado?: string } };
};

export function catalogPage(chrome: PageChrome, view: CatalogView) {
  const keep = html`<input type="hidden" name="q" value="${view.query}">${view.showArchived ? html`<input type="hidden" name="archivados" value="1">` : ""}<input type="hidden" name="pagina" value="${view.page}">`;
  let lastProduct = "";
  const rows = view.variants.map((variant) => {
    const key = variantKey(variant.id);
    const form = `f-${key}`;
    const rejected = view.rejected?.variantId === variant.id ? view.rejected : undefined;
    const name = variant.title === "Default Title" ? variant.productTitle : `${variant.productTitle}, ${variant.title}`;
    const value = { precio: rejected?.values.precio ?? String(variant.priceClp), stock: rejected?.values.stock ?? (variant.stock === null ? "" : String(variant.stock)), sinControl: rejected?.values.sinControl ?? variant.stock === null, estado: rejected?.values.estado ?? variant.status };
    const header = variant.productId !== lastProduct ? html`<tr class="product"><td colspan="6">${variant.productTitle}</td></tr>` : "";
    lastProduct = variant.productId;
    const option = (status: NativeCatalogStatus) => html`<option value="${status}"${value.estado === status ? new Markup(" selected") : ""}>${STATUS_NAMES[status]}</option>`;
    return html`${header}<tr id="v-${key}">
      <td data-label="Variante">${variantName(variant.title)}<div class="muted">SKU ${variant.sku}</div></td>
      <td data-label="Precio (pesos)"><label class="sr" for="p-${key}">Precio en pesos de ${name}</label><input type="text" inputmode="numeric" id="p-${key}" name="precio" form="${form}" value="${value.precio}" required${rejected?.errors.precio ? new Markup(` class="invalid" aria-describedby="pe-${key}"`) : ""}>${rejected?.errors.precio ? html`<div class="error" role="alert" id="pe-${key}">${rejected.errors.precio}</div>` : ""}</td>
      <td data-label="Stock"><label class="sr" for="s-${key}">Unidades en stock de ${name}</label><input type="text" inputmode="numeric" id="s-${key}" name="stock" form="${form}" value="${value.stock}"${rejected?.errors.stock ? new Markup(` class="invalid" aria-describedby="se-${key}"`) : ""}>
        <label class="inline"><input type="checkbox" name="sinControl" value="1" form="${form}"${value.sinControl ? new Markup(" checked") : ""}> <span>Sin control de stock</span></label>${rejected?.errors.stock ? html`<div class="error" role="alert" id="se-${key}">${rejected.errors.stock}</div>` : ""}</td>
      <td data-label="Estado"><label class="sr" for="e-${key}">Estado de ${name}</label><select id="e-${key}" name="estado" form="${form}">${option("active")}${option("draft")}${option("archived")}</select>${rejected?.errors.estado ? html`<div class="error" role="alert">${rejected.errors.estado}</div>` : ""}</td>
      <td data-label="Último cambio" class="muted">${formatDate(variant.updatedAt)}</td>
      <td>
        <form id="${form}" method="post" action="/panel/catalogo/variantes/${key}">${csrfField(chrome)}${keep}<button type="submit">Guardar<span class="sr"> ${name}</span></button></form>
        <details><summary class="muted">Quitar</summary><form method="post" action="/panel/catalogo/variantes/${key}/quitar">${csrfField(chrome)}${keep}<p class="muted">Se quita del catálogo. Si ya tiene pedidos, queda archivada en vez de borrarse.</p><button class="quiet" type="submit">Sí, quitar<span class="sr"> ${name}</span></button></form></details>
      </td>
    </tr>`;
  });
  const pageLink = (target: number, text: string) => html`<a href="/panel/catalogo?q=${encodeURIComponent(view.query)}${view.showArchived ? "&archivados=1" : ""}${view.filter ? `&filtro=${encodeURIComponent(view.filter)}` : ""}&pagina=${target}">${text}</a>`;
  return page({ ...chrome, session: chrome.session && { ...chrome.session, active: "catalogo" } }, "Catálogo", html`
    ${flash(view.flash)}
    ${view.rejected ? html`<div class="bad" role="alert">No se guardó el cambio: revisa los campos marcados.</div>` : ""}
    <div class="actions"><a class="button" href="/panel/catalogo/importar">Importar un archivo</a><a class="button quiet" href="/panel/catalogo/nuevo">Agregar un producto</a><a class="button quiet" href="/panel/catalogo/exportar.csv">Descargar el catálogo</a></div>
    <form method="get" action="/panel/catalogo" role="search">
      <label for="q">Buscar por nombre o SKU</label>
      <input type="search" id="q" name="q" value="${view.query}">
      <label class="inline"><input type="checkbox" name="archivados" value="1"${view.showArchived ? new Markup(" checked") : ""}> <span>Mostrar también los archivados</span></label>
      <div class="actions"><button class="quiet" type="submit">Buscar</button>${view.query || view.filter ? html`<a href="/panel/catalogo">Ver todo</a>` : ""}</div>
    </form>
    <p class="muted" role="status">${view.total === 0 ? (view.query || view.filter ? "Ningún producto coincide con la búsqueda." : "Todavía no hay productos.") : `${plural(view.total, "variante", "variantes")}${view.filter === "sin-stock" ? " activas sin stock" : ""}. Los precios son en pesos chilenos, con IVA incluido.`}</p>
    ${view.total === 0 ? "" : html`<table class="stack"><thead><tr><th>Variante</th><th>Precio (pesos)</th><th>Stock</th><th>Estado</th><th>Último cambio</th><th><span class="sr">Acciones</span></th></tr></thead><tbody>${rows}</tbody></table>`}
    ${view.pages > 1 ? html`<nav class="actions" aria-label="Páginas">${view.page > 1 ? pageLink(view.page - 1, "← Anterior") : ""}<span class="muted">Página ${view.page} de ${view.pages}</span>${view.page < view.pages ? pageLink(view.page + 1, "Siguiente →") : ""}</nav>` : ""}
    <p class="help">«Pausado» esconde el producto de los agentes sin borrarlo. «Sin control de stock» significa que siempre se puede comprar.</p>`);
}

export const NEW_PRODUCT_VARIANTS = 6;
export type NewProductView = { values: Record<string, string>; errors: Record<string, string> };

export function newProductPage(chrome: PageChrome, view: NewProductView) {
  const value = (name: string) => view.values[name] ?? "";
  const field = (name: string, label: string, help: string, attributes = "") => html`
    <div><label for="${name}">${label}</label>${help ? html`<div class="help" id="${name}-h">${help}</div>` : ""}
    <input type="text" id="${name}" name="${name}" value="${value(name)}" ${new Markup(attributes)}${view.errors[name] ? new Markup(' class="invalid"') : ""} aria-describedby="${help ? `${name}-h ` : ""}${view.errors[name] ? `${name}-e` : ""}">
    ${view.errors[name] ? html`<div class="error" role="alert" id="${name}-e">${view.errors[name]}</div>` : ""}</div>`;
  const variants = Array.from({ length: NEW_PRODUCT_VARIANTS }, (_unused, index) => {
    const n = index + 1;
    return html`<fieldset><legend>Variante ${n}${n === 1 ? "" : " (opcional)"}</legend>
      <div class="grid">
        ${field(`v${n}_nombre`, "Nombre de la variante", n === 1 ? "Por ejemplo «Azul / M». Déjalo vacío si el producto tiene una sola versión." : "Por ejemplo «Rojo / L».", 'maxlength="200"')}
        ${field(`v${n}_precio`, "Precio en pesos", "Sólo números, con IVA incluido: 12990.", 'inputmode="numeric"')}
        ${field(`v${n}_stock`, "Unidades en stock", "Déjalo vacío si no controlas el stock.", 'inputmode="numeric"')}
        ${field(`v${n}_sku`, "SKU (código)", "Opcional: si lo dejas vacío, se crea uno.", 'maxlength="64" spellcheck="false"')}
      </div>
      <label class="inline"><input type="checkbox" name="v${n}_continuar" value="1"${value(`v${n}_continuar`) ? new Markup(" checked") : ""}> <span>Seguir vendiendo aunque el stock llegue a 0 (venta por encargo)</span></label>
    </fieldset>`;
  });
  return page({ ...chrome, session: chrome.session && { ...chrome.session, active: "catalogo" } }, "Agregar un producto", html`
    <p>Para muchos productos a la vez es más rápido <a href="/panel/catalogo/importar">importar un archivo</a>.</p>
    ${Object.keys(view.errors).length > 0 ? html`<div class="bad" role="alert">No se guardó el producto: revisa los campos marcados.</div>` : ""}
    <form method="post" action="/panel/catalogo/nuevo" autocomplete="off">${csrfField(chrome)}
      ${field("nombre", "Nombre del producto", "Como lo verán los compradores. Si ya existe un producto con ese nombre, las variantes se agregan a él.", 'maxlength="200" required')}
      ${field("imagen", "Dirección de la imagen (opcional)", "Un enlace que empiece con https:// a una foto del producto.", 'inputmode="url" spellcheck="false"')}
      <p class="help">Llena una variante por cada versión del producto (talla, color). Las que dejes completamente vacías no se crean.</p>
      ${variants}
      <div class="actions"><button type="submit">Agregar al catálogo</button><a href="/panel/catalogo">Cancelar</a></div>
    </form>`);
}

// --------------------------------------------------------------------------------------------- import

const IMPORT_SCRIPT = `(function(){
var box=document.getElementById("elegir"),file=document.getElementById("archivo"),out=document.getElementById("contenido"),name=document.getElementById("nombreArchivo"),state=document.getElementById("estadoArchivo"),max=${IMPORT_LIMITS.maxBytes};
if(!box||!file||!window.FileReader)return;
box.hidden=false;
function say(text,bad){state.textContent=text;state.className=bad?"error":"help";}
function read(f,encoding){var r=new FileReader();r.onload=function(){var t=String(r.result||"");
if(t.indexOf("\\uFFFD")>=0&&encoding==="utf-8"){read(f,"windows-1252");return;}
out.value=t;name.value=f.name;say("Listo: "+f.name+" ("+Math.max(1,Math.round(f.size/1024))+" KB). Ahora presiona «Ver vista previa».",false);};
r.onerror=function(){say("No se pudo leer el archivo. Intenta de nuevo o pega su contenido más abajo.",true);};r.readAsText(f,encoding);}
file.addEventListener("change",function(){out.value="";name.value="";var f=file.files&&file.files[0];if(!f)return;
if(f.size>max){say("El archivo pesa más de ${Math.round(IMPORT_LIMITS.maxBytes / 1_000_000)} MB. Exporta menos productos a la vez.",true);file.value="";return;}
read(f,"utf-8");});
})();`;

export type ImportView = { hasCatalog: boolean; error?: { message: string; details: string[] }; pasted?: string };

export function importPage(chrome: PageChrome, view: ImportView) {
  return page({ ...chrome, session: chrome.session && { ...chrome.session, active: "catalogo" } }, "Importar tu catálogo", html`
    <p>Sube el archivo de productos que tu tienda actual ya sabe exportar. <strong>No se cambia nada hasta que revises la vista previa y confirmes.</strong></p>
    ${view.error ? html`<div class="bad" role="alert"><strong>${view.error.message}</strong>${view.error.details.length > 0 ? html`<ul class="plain">${view.error.details.map((detail) => html`<li>${detail}</li>`)}</ul>` : ""}</div>` : ""}
    <details${view.hasCatalog ? "" : new Markup(" open")}><summary>¿De dónde saco el archivo?</summary>
      <ul class="plain">
        <li><strong>Shopify:</strong> en el administrador entra a Productos, presiona Exportar y elige «Archivo CSV sin formato». Shopify te lo envía por correo o lo descarga.</li>
        <li><strong>WooCommerce:</strong> en WordPress entra a Productos → Todos los productos, presiona Exportar y luego «Generar CSV» con todas las columnas.</li>
        <li><strong>Sin tienda online, o con una planilla propia:</strong> <a href="/panel/catalogo/plantilla.csv">descarga la plantilla de Setareh</a>, llénala en Excel o Google Sheets y guárdala como CSV.</li>
        ${view.hasCatalog ? html`<li><strong>Para cambiar lo que ya tienes aquí:</strong> <a href="/panel/catalogo/exportar.csv">descarga tu catálogo actual</a>, edítalo y vuelve a subirlo.</li>` : ""}
      </ul>
    </details>
    <form method="post" action="/panel/catalogo/importar" autocomplete="off">${csrfField(chrome)}
      <input type="hidden" id="contenido" name="contenido" value=""><input type="hidden" id="nombreArchivo" name="archivo" value="">
      <div id="elegir" hidden>
        <label for="archivo">Archivo CSV de productos</label>
        <div class="help">Hasta ${Math.round(IMPORT_LIMITS.maxBytes / 1_000_000)} MB y ${IMPORT_LIMITS.maxRows} filas. El archivo se lee en tu navegador.</div>
        <input type="file" id="archivo" accept=".csv,text/csv,text/plain">
        <div class="help" id="estadoArchivo" role="status"></div>
      </div>
      <noscript><p class="note">Tu navegador tiene JavaScript desactivado, así que no puede leer el archivo por ti: ábrelo con un editor de texto, copia todo su contenido y pégalo aquí abajo.</p></noscript>
      <details${view.pasted ? new Markup(" open") : ""}><summary>O pega aquí el contenido del archivo</summary>
        <label for="pegado">Contenido del archivo CSV</label>
        <textarea id="pegado" name="pegado" spellcheck="false">${view.pasted ?? ""}</textarea>
      </details>
      <div class="actions"><button type="submit">Ver vista previa</button><a href="/panel/catalogo">Cancelar</a></div>
    </form>`, IMPORT_SCRIPT);
}

/** Enough rows to review a real file on a phone; the counts above each table always tell the whole number. */
const PREVIEW_ROWS = 300;

function limited<T>(items: T[], row: (item: T) => Markup, columns: number) {
  return html`${items.slice(0, PREVIEW_ROWS).map(row)}${items.length > PREVIEW_ROWS ? html`<tr><td colspan="${columns}" class="muted">… y ${items.length - PREVIEW_ROWS} más que no se muestran aquí.</td></tr>` : ""}`;
}

const itemName = (item: { product: string; variant: string; sku: string }) => html`${item.product}${item.variant === "Default Title" ? "" : ` · ${item.variant}`}<div class="muted">SKU ${item.sku}</div>`;
const itemNotes = (item: PreviewItem) => (item.notes.length > 0 ? html`<ul class="plain muted">${item.notes.map((note) => html`<li>${note}</li>`)}</ul>` : "");
const stockCompare = (item: PreviewItem) => (item.stock.current === undefined ? stockText(item.stock.file) : item.stock.differs ? html`Ahora ${stockText(item.stock.current)} · en el archivo ${stockText(item.stock.file)}` : stockText(item.stock.file));

function issuesTable(issues: ImportIssue[]) {
  return html`<table class="stack"><thead><tr><th>Fila</th><th>Producto</th><th>Motivo</th></tr></thead><tbody>${limited(issues, (issue) => html`<tr><td data-label="Fila">${issue.line}</td><td data-label="Producto">${issue.label}</td><td data-label="Motivo">${issue.reason}</td></tr>`, 3)}</tbody></table>`;
}

export type PreviewView = { id: string; preview: ImportPreview; expiresAt: string; stale?: boolean };

export function previewPage(chrome: PageChrome, view: PreviewView) {
  const { preview } = view;
  const { counts } = preview;
  const creates = preview.items.filter((item) => item.kind === "create");
  const changes = preview.items.filter((item) => item.kind === "change");
  const same = preview.items.filter((item) => item.kind === "same");
  const writable = counts.create + counts.change + counts.same > 0;
  return page({ ...chrome, session: chrome.session && { ...chrome.session, active: "catalogo" } }, "Revisa antes de importar", html`
    ${view.stale ? html`<div class="warn" role="alert"><strong>Tu catálogo cambió después de preparar esta vista previa</strong>, así que la volvimos a calcular con los datos de ahora. Revísala otra vez antes de confirmar.</div>` : ""}
    <p>Archivo${preview.fileName ? html` <strong>${preview.fileName}</strong>` : ""} reconocido como <strong>${IMPORT_FORMAT_NAMES[preview.format]}</strong>. <strong>Todavía no se cambió nada.</strong></p>
    ${preview.warnings.map((warning) => html`<div class="warn" role="alert">${warning}</div>`)}
    <ul class="plain">
      <li><strong>${counts.create}</strong> ${counts.create === 1 ? "producto o variante nueva se crea" : "productos o variantes nuevas se crean"}.</li>
      <li><strong>${counts.change}</strong> ${counts.change === 1 ? "cambia de precio o de datos" : "cambian de precio o de datos"}.</li>
      <li><strong>${counts.same}</strong> ${counts.same === 1 ? "queda igual" : "quedan iguales"} en precio y datos.</li>
      ${counts.stockDiffers > 0 ? html`<li><strong>${counts.stockDiffers}</strong> de los que ya tienes ${counts.stockDiffers === 1 ? "trae" : "traen"} en el archivo un stock distinto al de ahora: decide abajo qué hacer con el stock.</li>` : ""}
      ${counts.errors > 0 ? html`<li><strong>${counts.errors}</strong> ${counts.errors === 1 ? "fila tiene un error y no se importa" : "filas tienen errores y no se importan"}.</li>` : ""}
      ${counts.skipped > 0 ? html`<li><strong>${counts.skipped}</strong> ${counts.skipped === 1 ? "fila se omite porque no es un producto que se venda por este canal" : "filas se omiten porque no son productos que se vendan por este canal"}.</li>` : ""}
    </ul>
    ${writable ? html`
    <form method="post" action="/panel/catalogo/importar/${view.id}/confirmar">${csrfField(chrome)}
      ${counts.change + counts.same === 0 ? html`<input type="hidden" name="stock" value="keep">` : html`<fieldset><legend>¿Qué hacemos con el stock de los productos que ya tienes?</legend>
        <label class="inline"><input type="radio" name="stock" value="keep" checked> <span><strong>Actualizar precios y datos, conservar el stock actual.</strong> Recomendado: si vendiste algo desde que exportaste el archivo, tu stock de ahora es el correcto.</span></label>
        <label class="inline"><input type="radio" name="stock" value="replace"> <span><strong>Reemplazar también el stock con el del archivo.</strong> Úsalo sólo si acabas de exportar el archivo y su stock es el real.</span></label>
        <p class="help">Los productos nuevos siempre toman el stock del archivo.</p>
      </fieldset>`}
      ${counts.absent > 0 ? html`<fieldset><legend>Productos que no vienen en el archivo</legend>
        <p>${plural(counts.absent, "variante activa de tu catálogo no viene", "variantes activas de tu catálogo no vienen")} en este archivo. Se dejan como están, salvo que marques esta opción.</p>
        <label class="inline"><input type="checkbox" name="pausar" value="1"> <span>Pausar los productos que no vienen en el archivo (no se borran; puedes reactivarlos cuando quieras).</span></label>
        <details><summary>Ver cuáles son</summary><ul class="plain">${preview.absent.slice(0, PREVIEW_ROWS).map((item) => html`<li>${item.product}${item.variant === "Default Title" ? "" : ` · ${item.variant}`} <span class="muted">(SKU ${item.sku})</span></li>`)}${preview.absent.length > PREVIEW_ROWS ? html`<li class="muted">… y ${preview.absent.length - PREVIEW_ROWS} más.</li>` : ""}</ul></details>
      </fieldset>` : ""}
      <div class="actions"><button type="submit">Confirmar e importar</button></div>
    </form>` : html`<div class="bad" role="alert">Ninguna fila de este archivo se puede importar. Corrige los errores de abajo y vuelve a subirlo.</div>`}
    <form method="post" action="/panel/catalogo/importar/${view.id}/cancelar">${csrfField(chrome)}<div class="actions"><button class="quiet" type="submit">Cancelar, no cambiar nada</button><span class="muted">Esta vista previa vence el ${formatDate(view.expiresAt)}.</span></div></form>
    ${counts.errors > 0 ? html`<h2>Filas con error (${counts.errors})</h2><p class="help">Estas filas no se importan. Corrígelas en tu tienda o en el archivo y vuelve a subirlo; el resto se puede importar igual.</p>${issuesTable(preview.errors)}` : ""}
    ${counts.change > 0 ? html`<h2>Cambian (${counts.change})</h2><table class="stack"><thead><tr><th>Producto</th><th>Qué cambia</th><th>Stock</th></tr></thead><tbody>${limited(changes, (item) => html`<tr>
      <td data-label="Producto">${itemName(item)}</td>
      <td data-label="Qué cambia">${item.changes.map((change) => html`<div>${change.what}: <span class="from">${change.from}</span> <span aria-hidden="true">→</span><span class="sr"> pasa a </span> <strong>${change.to}</strong></div>`)}${itemNotes(item)}</td>
      <td data-label="Stock">${stockCompare(item)}</td></tr>`, 3)}</tbody></table>` : ""}
    ${counts.create > 0 ? html`<h2>Se crean (${counts.create})</h2><table class="stack"><thead><tr><th>Producto</th><th>Precio</th><th>Stock</th></tr></thead><tbody>${limited(creates, (item) => html`<tr>
      <td data-label="Producto">${itemName(item)}${itemNotes(item)}</td><td data-label="Precio">${formatClp(item.priceClp)}</td><td data-label="Stock">${stockText(item.stock.file)}</td></tr>`, 3)}</tbody></table>` : ""}
    ${counts.skipped > 0 ? html`<h2>Se omiten (${counts.skipped})</h2>${issuesTable(preview.skipped)}` : ""}
    ${counts.same > 0 ? html`<details><summary>Quedan iguales (${counts.same})</summary><table class="stack"><thead><tr><th>Producto</th><th>Precio</th><th>Stock</th></tr></thead><tbody>${limited(same, (item) => html`<tr>
      <td data-label="Producto">${itemName(item)}</td><td data-label="Precio">${formatClp(item.priceClp)}</td><td data-label="Stock">${stockCompare(item)}</td></tr>`, 3)}</tbody></table></details>` : ""}`);
}

export function importAppliedPage(chrome: PageChrome, input: { appliedAt: string; summary: { created: number; updated: number; unchanged: number; paused: number; stock: string } }) {
  const { summary } = input;
  return page({ ...chrome, session: chrome.session && { ...chrome.session, active: "catalogo" } }, "Importación lista", html`
    <div class="ok" role="status"><strong>Tu catálogo quedó actualizado</strong> el ${formatDate(input.appliedAt)}.</div>
    <ul class="plain">
      <li><strong>${summary.created}</strong> ${summary.created === 1 ? "nuevo" : "nuevos"}.</li>
      <li><strong>${summary.updated}</strong> ${summary.updated === 1 ? "actualizado" : "actualizados"}.</li>
      <li><strong>${summary.unchanged}</strong> sin cambios.</li>
      ${summary.paused > 0 ? html`<li><strong>${summary.paused}</strong> ${summary.paused === 1 ? "pausado por no venir" : "pausados por no venir"} en el archivo.</li>` : ""}
      <li>${summary.stock === "replace" ? "El stock se reemplazó con el del archivo." : "El stock de los productos que ya tenías se conservó."}</li>
    </ul>
    <div class="actions"><a class="button" href="/panel/catalogo">Ver el catálogo</a><a class="button quiet" href="/panel">Volver al inicio</a></div>`);
}

// --------------------------------------------------------------------------------------------- orders

export function ordersPage(chrome: PageChrome, view: { orders: NativeOrderSummary[]; total: number; page: number; pages: number; fulfilments: Map<number, OrderFulfilment>; flash?: string }) {
  return page({ ...chrome, session: chrome.session && { ...chrome.session, active: "pedidos" } }, "Pedidos", html`
    ${flash(view.flash)}
    <p class="muted">Pedidos pagados y confirmados en la red Stellar, del más nuevo al más antiguo.</p>
    ${view.total === 0 ? html`<p>Todavía no tienes pedidos.</p>` : ordersTable(view.orders, view.fulfilments)}
    ${view.pages > 1 ? html`<nav class="actions" aria-label="Páginas">${view.page > 1 ? html`<a href="/panel/pedidos?pagina=${view.page - 1}">← Más nuevos</a>` : ""}<span class="muted">Página ${view.page} de ${view.pages}</span>${view.page < view.pages ? html`<a href="/panel/pedidos?pagina=${view.page + 1}">Más antiguos →</a>` : ""}</nav>` : ""}`);
}

/** A public explorer for the network the order was paid on; only for something that is a transaction hash. */
export function explorerUrl(network: string | null, hash: string | null) {
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return undefined;
  return `https://stellar.expert/explorer/${network === PUBNET ? "public" : "testnet"}/tx/${hash.toLowerCase()}`;
}

export function orderPage(chrome: PageChrome, view: { order: NativeOrderDetail; fulfilment: OrderFulfilment | undefined; flash?: string; error?: string }) {
  const { order, fulfilment } = view;
  const explorer = explorerUrl(order.network, order.transactionHash);
  const shipped = fulfilment?.status === "shipped";
  const path = `/panel/pedidos/${order.order.replace("#", "")}`;
  return page({ ...chrome, session: chrome.session && { ...chrome.session, active: "pedidos" } }, `Pedido ${order.order}`, html`
    ${flash(view.flash)}
    ${order.test ? html`<div class="warn" role="note"><span class="test">PRUEBA · NO DESPACHAR</span> Este pedido se pagó con USDC de prueba (testnet), que no tiene valor. No envíes nada.</div>` : ""}
    <p><a href="/panel/pedidos">← Todos los pedidos</a></p>
    <dl class="facts">
      <dt>Fecha</dt><dd>${formatDate(order.date)}</dd>
      <dt>Total</dt><dd><strong>${formatClp(order.totalClp)}</strong> pesos</dd>
      <dt>Pagado</dt><dd>${order.amountUsdc ? `${order.amountUsdc} USDC` : "Sin dato"} ${order.network === PUBNET ? "(dinero real)" : "(de prueba, testnet)"}</dd>
      <dt>Comprobante del pago</dt><dd>${order.transactionHash ? html`<code>${order.transactionHash}</code>${explorer ? html`<div><a href="${explorer}" rel="noopener noreferrer" target="_blank">Ver la transacción en un explorador público de Stellar</a></div>` : ""}` : "Sin dato"}</dd>
    </dl>
    <h2>Productos</h2>
    <table class="stack"><thead><tr><th>Producto</th><th>Cantidad</th><th>Precio unitario</th><th>Subtotal</th></tr></thead><tbody>
      ${order.items.map((item) => html`<tr><td data-label="Producto">${item.title}<div class="muted">SKU ${item.sku}</div></td><td data-label="Cantidad">${item.quantity}</td><td data-label="Precio unitario">${formatClp(item.unitPriceClp)}</td><td data-label="Subtotal">${formatClp(item.unitPriceClp * item.quantity)}</td></tr>`)}
      ${order.shipping ? html`<tr><td data-label="Envío">${order.shipping.title}</td><td></td><td></td><td data-label="Costo">${formatClp(order.shipping.priceClp)}</td></tr>` : ""}
    </tbody></table>
    <h2>Enviar a</h2>
    ${order.shipTo ? html`<dl class="facts">
      <dt>Nombre</dt><dd>${order.shipTo.name}</dd>
      <dt>Dirección</dt><dd>${order.shipTo.address1}${order.shipTo.address2 ? `, ${order.shipTo.address2}` : ""}</dd>
      <dt>Ciudad</dt><dd>${order.shipTo.city}${order.shipTo.province ? `, ${order.shipTo.province}` : ""}</dd>
      <dt>Código postal</dt><dd>${order.shipTo.zip}</dd>
      <dt>País</dt><dd>${order.shipTo.country}</dd>
      ${order.shipTo.phone ? html`<dt>Teléfono</dt><dd>${order.shipTo.phone}</dd>` : ""}
      ${order.email ? html`<dt>Correo</dt><dd>${order.email}</dd>` : ""}
    </dl><p class="help">Usa estos datos sólo para despachar este pedido. Setareh los elimina automáticamente pasado el plazo de retención.</p>`
    : html`<div class="note" role="note"><strong>Datos eliminados.</strong> El nombre, la dirección y el correo de quien compró se eliminaron${order.personalDataPurgedAt ? ` el ${formatDate(order.personalDataPurgedAt, false)}` : ""} según la política de retención de datos. El resto del pedido se conserva.</div>`}
    <h2>Despacho</h2>
    ${view.error ? html`<div class="bad" role="alert">${view.error}</div>` : ""}
    ${order.test ? html`<p>Los pedidos de prueba no se despachan ni se marcan.</p>` : html`
      <p>${shipped ? html`<span class="pill on">Despachado</span> el ${formatDate(fulfilment!.shippedAt)}` : html`<span class="pill off">Pendiente</span>`}</p>
      <form method="post" action="${path}/despacho">${csrfField(chrome)}
        <input type="hidden" name="estado" value="shipped">
        <label for="nota">Nota de seguimiento (opcional)</label>
        <div class="help" id="nota-h">Por ejemplo la empresa de transporte y el número de seguimiento. Hasta 200 caracteres. No escribas aquí datos de quien compró.</div>
        <input type="text" id="nota" name="nota" maxlength="200" value="${fulfilment?.trackingNote ?? ""}" aria-describedby="nota-h">
        <div class="actions"><button type="submit">${shipped ? "Guardar la nota" : "Marcar como despachado"}</button></div>
      </form>
      ${shipped ? html`<form method="post" action="${path}/despacho">${csrfField(chrome)}<input type="hidden" name="estado" value="pending"><button class="quiet" type="submit">Volver a pendiente</button></form>` : ""}`}`);
}
