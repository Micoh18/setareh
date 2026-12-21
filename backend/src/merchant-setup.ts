import { createHash, randomBytes } from "node:crypto";
import { Asset, StrKey } from "@stellar/stellar-sdk";
import type { MerchantRecord, SetarehDatabase, SetupTokenLookup } from "./db.js";
import { PUBNET, TESTNET, endpointsFor, isStellarNetwork, passphraseFor, usdcAddressFor, type NetworkConfig, type StellarNetwork } from "./networks.js";

/**
 * The store's own setup page. After approving the app in Shopify the owner lands here and enters the
 * Stellar address that receives the store's payments and its two caps (per order, per UTC day). Nobody
 * at Setareh types them. The link carries a random token bound to the shop, valid for a limited time and
 * spent on the first successful save; getting a new link means going through Shopify's consent again,
 * so only someone with a session in that store can set or change where its money goes.
 *
 * A native store has no Shopify to vouch for its owner. Its link is issued by the operator
 * (`npm run merchant -- setup-link`) and handed to the owner in person: holding it is the proof of
 * ownership. It is the same kind of token, in the same table, with the same life and the same single use;
 * the page it opens lives at a path, and speaks in words, that do not mention Shopify.
 */
export const SHOPIFY_SETUP_PATH = "/shopify/setup";
/** Where a native store's link points. Served by every instance, with or without Shopify configured. */
export const SETUP_PATH = "/setup";
export type SetupPath = typeof SHOPIFY_SETUP_PATH | typeof SETUP_PATH;

/**
 * Two hours, not thirty minutes: a first-time owner often has to create a Stellar account and add the
 * USDC trustline before the form can be saved, and on 25 Nov the shorter window ran out mid-way. The
 * link is still single-use and only handed out right after consent in Shopify, so the longer window only
 * matters to someone who already holds that fresh link.
 */
export const SETUP_TOKEN_TTL_MS = 2 * 60 * 60_000;
/** Sanity bound for a cap typed into the form; real limits are the store's choice. */
const MAX_CAP_USDC = 1_000_000;

const hashToken = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");

/**
 * Issues the single-use link of a store: for a shop that just completed OAuth, or (with `path` SETUP_PATH and
 * the store's id as `shop`, which is what a native store has in that column) for a native store whose
 * operator asked for one. Only the token's hash is stored.
 */
export function createSetupLink(db: SetarehDatabase, shop: string, at = Date.now(), path: SetupPath = SHOPIFY_SETUP_PATH) {
  const token = randomBytes(32).toString("base64url");
  db.createSetupToken(hashToken(token), shop.toLowerCase(), new Date(at + SETUP_TOKEN_TTL_MS).toISOString(), at);
  return `${path}?token=${token}`;
}

const wellFormed = (token: unknown): token is string => typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token);

/** Live, expired or already used; undefined for anything Setareh does not know (malformed, never issued, or forgotten). */
export function findSetupToken(db: SetarehDatabase, token: unknown, at = Date.now()): SetupTokenLookup | undefined {
  return wellFormed(token) ? db.findSetupToken(hashToken(token), at) : undefined;
}

export function consumeSetupToken(db: SetarehDatabase, token: unknown, at = Date.now()) {
  return wellFormed(token) ? db.consumeSetupToken(hashToken(token), at) : undefined;
}

/** "2 horas", "90 minutos": the window as a person reads it, always derived from the constant. */
export function describeDuration(ms: number) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes % 60 === 0) return minutes === 60 ? "1 hora" : `${minutes / 60} horas`;
  return minutes === 1 ? "1 minuto" : `${minutes} minutos`;
}

/** A store's display name: what agents see. Shared by the setup form and the operator's rename command. */
export function validateStoreName(value: unknown): { ok: true; name: string } | { ok: false; message: string } {
  const name = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  if (name.length < 2 || name.length > 80) return { ok: false, message: "Escribe el nombre de la tienda (entre 2 y 80 caracteres)." };
  // Letters in any script (accents included), digits, spaces and the punctuation store names use. No markup, no control characters.
  if (!/^[\p{L}\p{M}\p{N} .,'’&()+\-_!¡?¿:/#@·]+$/u.test(name) || !/[\p{L}\p{N}]/u.test(name)) {
    return { ok: false, message: "Usa letras, números, espacios y signos simples (. , ' & - ( ) ! ?) en el nombre de la tienda." };
  }
  return { ok: true, name };
}

export type RecipientCheck = { ok: true } | { ok: false; reason: "invalid_address" | "account_not_found" | "no_usdc_trustline" | "horizon_unavailable" };

/**
 * Verifies that an address can actually receive the store's USDC: it exists on the store's network and trusts
 * that network's USDC. Without a network it means testnet.
 */
export type RecipientChecker = (address: string, network?: StellarNetwork) => Promise<RecipientCheck>;

/** A checker bound to one network's Horizon and USDC. */
export function createRecipientChecker(horizonUrl: string, fetchImpl: typeof fetch = fetch, network: StellarNetwork = TESTNET): RecipientChecker {
  const base = horizonUrl.replace(/\/+$/, "");
  return async (address) => {
    if (!StrKey.isValidEd25519PublicKey(address)) return { ok: false, reason: "invalid_address" };
    try {
      const response = await fetchImpl(`${base}/accounts/${address}`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
      if (response.status === 404) return { ok: false, reason: "account_not_found" };
      if (!response.ok) return { ok: false, reason: "horizon_unavailable" };
      const account = await response.json() as { balances?: Array<{ asset_type?: string; asset_code?: string; asset_issuer?: string }> };
      const trustsUsdc = (account.balances ?? []).some((line) => (line.asset_type === "credit_alphanum4" || line.asset_type === "credit_alphanum12")
        && Boolean(line.asset_code) && Boolean(line.asset_issuer) && new Asset(line.asset_code!, line.asset_issuer!).contractId(passphraseFor(network)) === usdcAddressFor(network));
      return trustsUsdc ? { ok: true } : { ok: false, reason: "no_usdc_trustline" };
    } catch {
      return { ok: false, reason: "horizon_unavailable" };
    }
  };
}

/** A checker that asks the Horizon of whichever network it is given (the store's own). */
export function createNetworkRecipientChecker(config: NetworkConfig, fetchImpl: typeof fetch = fetch): RecipientChecker {
  return (address, network = TESTNET) => createRecipientChecker(endpointsFor(config, network).horizonUrl, fetchImpl, network)(address);
}

/** How the network is named to a store owner. */
function networkLabel(network: StellarNetwork) {
  return network === PUBNET ? "la red principal de Stellar (pubnet, USDC real)" : "Stellar testnet";
}

export type SetupForm = { name: string; stellarRecipient: string; maxOrderUsdc: number; maxDayUsdc: number };
export type SetupFormErrors = Partial<Record<"name" | "stellarRecipient" | "maxOrderUsdc" | "maxDayUsdc", string>>;

export function recipientMessage(reason: Exclude<RecipientCheck, { ok: true }>["reason"], network: StellarNetwork = TESTNET) {
  switch (reason) {
    case "invalid_address": return "No es una dirección pública Stellar válida. Empieza con G y tiene 56 caracteres.";
    case "account_not_found": return `Esa cuenta todavía no existe en ${networkLabel(network)}. Créala y fondéala antes de continuar.`;
    case "no_usdc_trustline": return `La cuenta existe pero no puede recibir USDC: le falta la línea de confianza (trustline) al USDC de ${network === PUBNET ? "la red principal" : "testnet"}.`;
    case "horizon_unavailable": return "No se pudo consultar la red Stellar en este momento. Vuelve a intentarlo en unos minutos.";
  }
}

/**
 * Parses what the form posted; values are returned as typed plus the messages to show next to each field.
 * The address is checked on the store's current network. The form has no network field: only the operator
 * moves a store between networks (npm run merchant -- network).
 */
export async function validateSetupForm(body: Record<string, unknown>, checkRecipient: RecipientChecker, network: StellarNetwork = TESTNET): Promise<{ form: SetupForm; errors: SetupFormErrors }> {
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const amount = (value: unknown) => { const raw = text(value).replace(",", "."); return /^\d+(\.\d{1,7})?$/.test(raw) ? Number(raw) : Number.NaN; };
  const storeName = validateStoreName(body.name);
  const form: SetupForm = { name: storeName.ok ? storeName.name : text(body.name), stellarRecipient: text(body.stellarRecipient), maxOrderUsdc: amount(body.maxOrderUsdc), maxDayUsdc: amount(body.maxDayUsdc) };
  const errors: SetupFormErrors = {};
  if (!storeName.ok) errors.name = storeName.message;
  const cap = (value: number) => Number.isFinite(value) && value > 0 && value <= MAX_CAP_USDC;
  if (!cap(form.maxOrderUsdc)) errors.maxOrderUsdc = "Escribe un monto en USDC mayor que cero, sólo con números.";
  if (!cap(form.maxDayUsdc)) errors.maxDayUsdc = "Escribe un monto en USDC mayor que cero, sólo con números.";
  else if (cap(form.maxOrderUsdc) && form.maxDayUsdc < form.maxOrderUsdc) errors.maxDayUsdc = "El tope por día no puede ser menor que el tope por orden.";
  const recipient = await checkRecipient(form.stellarRecipient, network);
  if (!recipient.ok) errors.stellarRecipient = recipientMessage(recipient.reason, network);
  return { form, errors };
}

/**
 * What may be written back into the address field after a failed save. Only a valid public key: if the
 * owner pasted a secret seed by mistake, it must not come back in the page, the browser history or a cache.
 */
export function echoableRecipient(value: unknown) {
  return typeof value === "string" && StrKey.isValidEd25519PublicKey(value.trim()) ? value.trim() : "";
}

/** Every value that reaches the page goes through this, including the ones the owner just typed. */
function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const PAGE_STYLE = "font-family:system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;line-height:1.5;color:#1f1b16";

function page(title: string, body: string) {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title></head><body style="${PAGE_STYLE}"><h1 style="font-size:1.4rem">${escapeHtml(title)}</h1>${body}</body></html>`;
}

export function setupMessagePage(title: string, message: string) {
  return page(title, `<p>${escapeHtml(message)}</p>`);
}

/**
 * What an old link shows. The store is named, with a link to start its install again, only when the
 * token itself matched a row: whoever holds it got it from that store's own consent in Shopify. A link
 * Setareh does not know gets the same generic page whether or not it ever existed.
 */
export function setupLinkGonePage(lookup: SetupTokenLookup | undefined, isValidShop: (shop: string) => boolean, platform: MerchantRecord["platform"] = "shopify") {
  const lifetime = describeDuration(SETUP_TOKEN_TTL_MS);
  // A WooCommerce store gets its link from the operator, as a native one does, and reads the same words.
  if (platform !== "shopify") {
    // A native store's owner cannot issue a link alone, and the page offers no shortcut to one: it names nobody.
    const nativeLead = lookup?.state === "used"
      ? "Este enlace de configuración ya se usó: la configuración de la tienda quedó guardada y el enlace no sirve una segunda vez."
      : lookup?.state === "expired"
        ? `Este enlace de configuración venció. Cada enlace dura ${lifetime} desde que se emite y sirve una sola vez. Lo que hayas preparado mientras tanto (la cuenta Stellar y su trustline a USDC) sigue sirviendo.`
        : `Este enlace de configuración no es válido, venció o ya se usó. Cada enlace dura ${lifetime} y sirve una sola vez.`;
    return page("El enlace ya no sirve", `<p>${escapeHtml(nativeLead)}</p><p>${escapeHtml("Para obtener uno nuevo, pídeselo a la persona de Setareh que te envió este. El enlace se entrega sólo a quien administra la tienda.")}</p>`);
  }
  const lead = lookup?.state === "used"
    ? "Este enlace de configuración ya se usó: la configuración de la tienda quedó guardada y el enlace no sirve una segunda vez."
    : lookup?.state === "expired"
      ? `Este enlace de configuración venció. Cada enlace dura ${lifetime} desde que se aprueba la app en Shopify y sirve una sola vez. Lo que hayas preparado mientras tanto (la cuenta Stellar y su trustline a USDC) sigue sirviendo.`
      : `Este enlace de configuración no es válido, venció o ya se usó. Cada enlace dura ${lifetime} y sirve una sola vez.`;
  const steps = "Para obtener uno nuevo, entra al administrador de Shopify de tu tienda, abre Apps y vuelve a abrir Setareh. Shopify te pedirá confirmar la autorización y te traerá aquí con un enlace nuevo.";
  const shop = lookup && isValidShop(lookup.shop) ? lookup.shop : undefined;
  const direct = shop
    ? `<p>O usa este enlace directo para la tienda <strong>${escapeHtml(shop)}</strong>: <a href="${escapeHtml(`/shopify/install?shop=${encodeURIComponent(shop)}`)}">volver a autorizar y recibir un enlace nuevo</a>.</p>`
    : "";
  return page("El enlace ya no sirve", `<p>${escapeHtml(lead)}</p><p>${escapeHtml(steps)}</p>${direct}`);
}

export function setupFormPage(input: { token: string; merchant: MerchantRecord; expiresAt: string; values?: Partial<Record<keyof SetupForm, string>>; errors?: SetupFormErrors; path?: SetupPath }) {
  const { merchant, errors = {} } = input;
  // Only a Shopify store came here through Shopify; a WooCommerce store's link was issued by the operator, like a native one's.
  const native = merchant.platform !== "shopify";
  // What the page says about where the link came from and how to get another; everything else is the same form.
  const words = native
    ? {
      renew: "Si vence, pide uno nuevo a la persona de Setareh que te lo envió.",
      intro: `La tienda <strong>${escapeHtml(merchant.name)}</strong> ya está registrada en Setareh.`,
      later: "Este enlace sirve una sola vez. Para cambiar estos datos más adelante, pide un enlace nuevo a Setareh.",
    }
    : {
      renew: "Si vence, vuelve a abrir la app desde el administrador de Shopify y recibirás uno nuevo.",
      intro: `La tienda <strong>${escapeHtml(merchant.shopDomain)}</strong> ya autorizó a Setareh.`,
      later: "Este enlace sirve una sola vez. Para cambiar estos datos más adelante, vuelve a abrir la app desde el administrador de Shopify.",
    };
  const network = isStellarNetwork(merchant.network) ? merchant.network : TESTNET;
  const current = {
    name: input.values?.name ?? merchant.name,
    stellarRecipient: input.values?.stellarRecipient ?? merchant.stellarRecipient,
    maxOrderUsdc: input.values?.maxOrderUsdc ?? (merchant.maxOrderUsdc === null ? "" : String(merchant.maxOrderUsdc)),
    maxDayUsdc: input.values?.maxDayUsdc ?? (merchant.maxDayUsdc === null ? "" : String(merchant.maxDayUsdc)),
  };
  const field = (name: keyof SetupForm, label: string, help: string, attributes: string) => `
    <label for="${name}" style="display:block;font-weight:600;margin-top:1.2rem">${escapeHtml(label)}</label>
    <div style="font-size:.9rem;color:#5c5348">${escapeHtml(help)}</div>
    <input id="${name}" name="${name}" value="${escapeHtml(current[name])}" ${attributes} required style="width:100%;box-sizing:border-box;padding:.55rem;margin-top:.3rem;font:inherit;border:1px solid ${errors[name] ? "#b3261e" : "#8a7f72"};border-radius:6px">
    ${errors[name] ? `<div role="alert" style="color:#b3261e;font-size:.9rem;margin-top:.25rem">${escapeHtml(errors[name]!)}</div>` : ""}`;
  const remaining = describeDuration(new Date(input.expiresAt).getTime() - Date.now());
  return page("Configura los cobros de tu tienda", `
    <div role="note" style="border:1px solid #d9c9a8;background:#fbf6ec;border-radius:6px;padding:.8rem 1rem;margin-bottom:1.2rem">
      <strong>Antes de empezar, ten lista</strong> una cuenta Stellar testnet ya creada, con fondos y con trustline a USDC. Si aún no la tienes, créala primero: al guardar, la página comprueba la cuenta en la red.
      <div style="margin-top:.4rem">Este enlace dura ${escapeHtml(describeDuration(SETUP_TOKEN_TTL_MS))} y te quedan unos <strong>${escapeHtml(remaining)}</strong>. ${escapeHtml(words.renew)}</div>
    </div>
    <p>${words.intro} Falta decir a qué cuenta llegan los pagos y cuánto puede venderse por este canal. Hasta guardar estos datos la tienda no recibe compras.</p>
    <form method="post" action="${input.path ?? SHOPIFY_SETUP_PATH}" autocomplete="off">
      <input type="hidden" name="token" value="${escapeHtml(input.token)}">
      ${field("name", "Nombre de la tienda", "Como quieres que aparezca para los agentes compradores.", 'maxlength="80"')}
      ${field("stellarRecipient", "Dirección Stellar que recibe los pagos", `La clave pública de tu cuenta (empieza con G). Debe existir en ${networkLabel(network)} y tener trustline a USDC. Nunca pegues aquí una clave secreta (las que empiezan con S).`, 'maxlength="56" spellcheck="false"')}
      ${field("maxOrderUsdc", "Tope por orden (USDC)", "Ninguna compra por este canal podrá superar este monto.", 'inputmode="decimal"')}
      ${field("maxDayUsdc", "Tope por día (USDC)", "Suma máxima de todas las compras de un día (el día cambia a las 00:00 UTC).", 'inputmode="decimal"')}
      <button type="submit" style="margin-top:1.6rem;padding:.65rem 1.2rem;font:inherit;font-weight:600;color:#fff;background:#b4532a;border:0;border-radius:6px;cursor:pointer">Guardar y activar</button>
    </form>
    <p style="font-size:.9rem;color:#5c5348;margin-top:1.6rem">${escapeHtml(words.later)}</p>`);
}
