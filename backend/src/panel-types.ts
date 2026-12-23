import type { NativeCatalogRow, NativeCatalogStatus, NativeVariantRecord } from "./db.js";

/**
 * Shapes shared by the store panel and the database section that serves it. They live here, and not in
 * db.ts, so that file only gains the tables and statements of the panel.
 */

/** A live panel session as the request handler needs it. Never carries the session id or its hash. */
export type PanelSessionRecord = { merchantId: string; createdAt: string; lastSeenAt: string; expiresAt: string };

/** A variant with the moment it last changed (a sale changes it too: it takes stock). */
export type PanelVariantRecord = NativeVariantRecord & { updatedAt: string };

/** When the owner (or the operator, with the command) last changed the catalog, and how. Sales do not count. */
export type PanelCatalogState = { updatedAt: string; source: "import" | "edit" | "created" } | null;

export type FulfilmentStatus = "pending" | "shipped";
export type OrderFulfilment = { orderNumber: number; status: FulfilmentStatus; trackingNote: string; shippedAt: string | null; updatedAt: string };

/** What a stored import preview must hold for the database to apply it; the panel keeps more in the same object. */
export type StoredImportPayload = {
  /** The rows that passed every check, exactly as they will be written. */
  rows: NativeCatalogRow[];
  /** Every SKU the file mentions, valid or not: none of them is paused as "absent from the file". */
  presentSkus: string[];
};

export type ImportPreviewRecord = {
  id: string; merchantId: string; createdAt: string; expiresAt: string; format: string; fileName: string;
  /** Empty once applied: the payload is only kept while it can still be confirmed. */
  payloadJson: string;
  /** Of the catalog the preview was computed against (everything but stock). */
  fingerprint: string;
  appliedAt: string | null; summaryJson: string | null;
};

export type ImportApplyResult =
  | { ok: true; created: number; updated: number; unchanged: number; paused: number }
  /** "gone": unknown, of another store, expired or already applied. "stale": the catalog changed after the preview. */
  | { ok: false; reason: "gone" | "stale" };

export type PanelVariantInput = { sku: string; title: string; priceClp: number; stock: number | null; policy: "DENY" | "CONTINUE"; status: NativeCatalogStatus };
