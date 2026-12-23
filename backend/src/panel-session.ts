import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { SetarehDatabase } from "./db.js";

/**
 * Who is in the store panel. A native store's owner has no password: the operator hands over a link, and
 * opening it starts a session kept on the server. This file holds the three secrets involved and what is
 * derived from them; none of them is ever stored or logged as issued:
 *
 *   login link token   32 random bytes in the link; the database keeps its SHA-256. Single use, short life.
 *   session id         32 random bytes in an HttpOnly cookie; the database keeps its SHA-256. The server
 *                      only ever accepts an id it generated itself, so a planted cookie opens nothing.
 *   CSRF token         derived from the session id with a different hash input, so it is bound to that one
 *                      session, needs no storage, and cannot be computed from what the database holds.
 */

export const PANEL_PATH = "/panel";
export const PANEL_LOGIN_PATH = "/panel/entrar";
export const PANEL_SESSION_COOKIE = "setareh_panel";
/** Proves the login form was served to this browser: a cross-site page cannot make someone enter another store's panel. */
export const PANEL_LOGIN_COOKIE = "setareh_panel_entrada";

/** One hour: long enough for a message to be read on a phone, short enough that a forgotten link is soon worthless. */
export const PANEL_LOGIN_TTL_MS = 60 * 60_000;
export const PANEL_LOGIN_MAX_TTL_MS = 24 * 60 * 60_000;

export type PanelSessionLimits = {
  /** A session nobody used for this long is over. */
  idleMs: number;
  /** A session ends this long after it started, however much it was used. */
  absoluteMs: number;
};

/**
 * The owner cannot start a session alone (every link comes from the operator), so the limits lean towards
 * not locking a small store out of its own panel mid-week; the money side is not reachable from a session at
 * all (the payout address only changes through a fresh setup link).
 */
export const DEFAULT_PANEL_SESSION_LIMITS: PanelSessionLimits = { idleMs: 12 * 60 * 60_000, absoluteMs: 7 * 24 * 60 * 60_000 };

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const newSecret = () => randomBytes(32).toString("base64url");
const wellFormed = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);

/** Constant-time comparison of two short secrets of any length. */
export function sameSecret(a: string, b: string) {
  const left = createHash("sha256").update(a, "utf8").digest();
  const right = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(left, right);
}

/** Issues the single-use link that opens a session of this store. Returns the path; the caller puts the origin in front. */
export function createPanelLink(db: SetarehDatabase, merchantId: string, at = Date.now(), ttlMs = PANEL_LOGIN_TTL_MS) {
  const token = newSecret();
  db.createPanelLoginToken(sha256(token), merchantId, new Date(at + ttlMs).toISOString(), at);
  return `${PANEL_LOGIN_PATH}?token=${token}`;
}

/** The store a link would open, without spending it; undefined for a malformed, unknown, expired or used one alike. */
export function peekPanelLink(db: SetarehDatabase, token: unknown, at = Date.now()) {
  return wellFormed(token) ? db.peekPanelLoginToken(sha256(token), at) : undefined;
}

export function redeemPanelLink(db: SetarehDatabase, token: unknown, at = Date.now()) {
  return wellFormed(token) ? db.consumePanelLoginToken(sha256(token), at) : undefined;
}

/** Starts a session and returns the id to put in the cookie. It is the only time the id exists outside the browser. */
export function startPanelSession(db: SetarehDatabase, merchantId: string, limits: PanelSessionLimits = DEFAULT_PANEL_SESSION_LIMITS, at = Date.now()) {
  const sessionId = newSecret();
  db.createPanelSession(sha256(sessionId), merchantId, new Date(at + limits.absoluteMs).toISOString(), at);
  return { sessionId, maxAgeSeconds: Math.floor(limits.absoluteMs / 1000) };
}

export function csrfTokenFor(sessionId: string) {
  return createHash("sha256").update(`setareh-panel-csrf\n${sessionId}`, "utf8").digest("base64url");
}

/** The cookies of a request by name. A name sent twice keeps its first value, as browsers order the most specific path first. */
export function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 1) continue;
    const name = part.slice(0, separator).trim();
    if (!cookies.has(name)) cookies.set(name, part.slice(separator + 1).trim());
  }
  return cookies;
}

export type PanelSession = { merchantId: string; csrfToken: string; expiresAt: string; /** Only to end this session; never rendered or logged. */ sessionId: string };

/** The live session a request's cookie names, if any. */
export function readPanelSession(db: SetarehDatabase, cookieHeader: string | undefined, limits: PanelSessionLimits = DEFAULT_PANEL_SESSION_LIMITS, at = Date.now()): PanelSession | undefined {
  const sessionId = parseCookies(cookieHeader).get(PANEL_SESSION_COOKIE);
  if (!wellFormed(sessionId)) return undefined;
  const session = db.findPanelSession(sha256(sessionId), limits.idleMs, at);
  return session ? { merchantId: session.merchantId, csrfToken: csrfTokenFor(sessionId), expiresAt: session.expiresAt, sessionId } : undefined;
}

export function endPanelSession(db: SetarehDatabase, sessionId: string, at = Date.now()) {
  return db.revokePanelSession(sha256(sessionId), at);
}

/** A value for the login form's own cookie and hidden field. */
export const newLoginNonce = newSecret;
export const isLoginNonce = wellFormed;

/**
 * A Set-Cookie value. Always HttpOnly (no script reads it), SameSite=Lax (not sent on cross-site POSTs) and
 * scoped to the panel's path (no other route of the service ever receives it). `secure` is false only for a
 * service reached on localhost without TLS.
 */
export function cookie(name: string, value: string, options: { secure: boolean; maxAgeSeconds: number; path?: string }) {
  return `${name}=${value}; Path=${options.path ?? PANEL_PATH}; Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}; HttpOnly; SameSite=Lax${options.secure ? "; Secure" : ""}`;
}
