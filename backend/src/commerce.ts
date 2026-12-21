import { createHash, randomUUID } from "node:crypto";
import type { SetarehConfig } from "./config.js";
import { SetarehDatabase, TransactionAlreadyRecordedError, merchantIdFromShop, type MerchantRecord, type QuoteRecord } from "./db.js";
import { rpc } from "@stellar/stellar-sdk";
import { FX_MAX_AGE_MINUTES, FxRateUnavailableError, createFxProvider, type FxRate, type FxRateProvider } from "./fx.js";
import { log } from "./log.js";
import { PUBNET, TESTNET, effectiveCaps, endpointsFor, isStellarNetwork, networkOpen, usdcAddressFor, valueNotice, type StellarNetwork } from "./networks.js";
import { verificationEvidence, verifySettlement, type ChainReaders, type VerificationResult } from "./settlement-verification.js";
import { createHorizonClient } from "./stellar-horizon.js";
import { describeSignedTransfer, usdcUnits, type ExpectedSettlement } from "./stellar-settlement.js";
import { availability, ShopifyClient } from "./shopify.js";
import type { StoreAddress, StoreDirectory, StoreLineItem, StorePlatform } from "./store-platform.js";

export type QuoteInput = { merchantId: string; items: StoreLineItem[]; email: string; shippingAddress: StoreAddress; userConfirmed: true; agentKeyId?: string };

/** Kept under its first name for the callers that predate other platforms; see store-platform.ts. */
export type ShopifyDirectory = StoreDirectory;
/** The store an instance defines from its environment; its id comes from its domain. */
type EnvironmentStore = StorePlatform & { readonly domain: string };

/** An error whose HTTP status and machine-readable code are part of the public contract. */
export class CommerceError extends Error {
  constructor(readonly code: string, message: string, readonly httpStatus: number, readonly details?: Record<string, unknown>) { super(message); this.name = "CommerceError"; }
}

/** First instant of the UTC day `at` falls in; the store's daily cap counts from here. */
export function utcDayStart(at: Date) {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate())).toISOString();
}

export const DEFAULT_VERIFICATION_POLICY = { attempts: 4, delayMs: 2_000 };

/** A stored network name as a known network; an unknown one is a corrupted row, never a guess. */
export function asNetwork(value: string): StellarNetwork {
  if (!isStellarNetwork(value)) throw new Error(`Unknown Stellar network ${value}.`);
  return value;
}

/** Network readers per network; tests inject one set (taken as testnet's) or one per network. */
export type ChainReadersByNetwork = Partial<Record<StellarNetwork, ChainReaders>>;

/** The conversion (fx.ts) and the flat shipping are defined in Chilean pesos, so catalog prices are read as CLP. */
const STORE_CURRENCY = "CLP";

/**
 * The rate a quote was priced with, as stored in it: both directions, where it came from and when the source
 * observed it (null for a configured rate). `usdcPerClp` is the exact factor: total in CLP × usdcPerClp, to
 * seven decimals, is the quote's amount.
 */
export function presentExchangeRate(quote: Pick<QuoteRecord, "fxRate" | "fxSource" | "fxObservedAt" | "currencyShopify">) {
  const usdcPerClp = Number(quote.fxRate);
  return { base: quote.currencyShopify, usdcPerClp: quote.fxRate, clpPerUsdc: Number.isFinite(usdcPerClp) && usdcPerClp > 0 ? (1 / usdcPerClp).toFixed(4) : null, source: quote.fxSource, observedAt: quote.fxObservedAt ?? null, maxAgeMinutes: quote.fxObservedAt ? FX_MAX_AGE_MINUTES : null };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class CommerceService {
  private readonly chainReaders = new Map<StellarNetwork, ChainReaders>();
  private readonly directory: StoreDirectory;
  /** Id of the store defined by this instance's environment, when there is one. */
  readonly environmentMerchantId?: string;
  /** Where a quote's CLP → USDC rate comes from; built from the configuration unless the caller injected one (tests). */
  readonly fx: FxRateProvider;

  /**
   * `shopify` is either the client of the one store this instance defines from its environment (that
   * store is registered here with the configured payout address and caps), or a directory that resolves
   * the client of any registered store.
   */
  constructor(readonly config: SetarehConfig, readonly db: SetarehDatabase, shopify: EnvironmentStore | (StoreDirectory & { environmentStore?: EnvironmentStore }), chain?: ChainReaders | ChainReadersByNetwork, fx?: FxRateProvider) {
    this.fx = fx ?? createFxProvider(config);
    const environmentStore = "clientFor" in shopify ? shopify.environmentStore : shopify;
    if (environmentStore) {
      const id = merchantIdFromShop(environmentStore.domain);
      db.upsertMerchant({ id, name: config.merchantName, shopDomain: environmentStore.domain, shopifyCredentialsRef: config.shopifyCredentialsRef, stellarRecipient: config.stellarMerchantAddress, maxOrderUsdc: config.maxQuoteUsdc, maxDayUsdc: config.maxDayUsdc ?? config.maxQuoteUsdc * 5 });
      this.environmentMerchantId = id;
    }
    this.directory = "clientFor" in shopify ? shopify : { clientFor: (merchant) => { if (merchant.id !== this.environmentMerchantId) throw new Error(`No Shopify client is configured for merchant ${merchant.id}.`); return shopify; } };
    if (chain && "rpc" in chain) this.chainReaders.set(TESTNET, chain as ChainReaders);
    else for (const [network, readers] of Object.entries(chain ?? {})) if (readers) this.chainReaders.set(asNetwork(network), readers as ChainReaders);
    // A store left on pubnet while the deployment lock is closed does not sell; say so loudly at start-up.
    for (const merchant of db.listMerchants()) {
      const gate = networkOpen(config, merchant.network);
      if (merchant.status === "active" && !gate.open) log("error", "merchant.network_locked", { merchantId: merchant.id, network: merchant.network, reason: gate.reason, action: "startup" });
    }
  }

  /** Any registered store, whatever its status; used once money has moved and the order must still be finished. */
  merchant(merchantId: string): MerchantRecord {
    const merchant = this.db.getMerchant(merchantId);
    if (!merchant) throw new CommerceError("merchant_not_found", "Merchant not found.", 404);
    return merchant;
  }

  /**
   * A store that may take new quotes and payments: active, with a payout address and both caps, on a network
   * that is open right now (testnet; pubnet only with the deployment lock open and its endpoints configured).
   */
  sellingMerchant(merchantId: string): MerchantRecord {
    const merchant = this.merchant(merchantId);
    if (merchant.status !== "active" || !merchant.stellarRecipient || merchant.maxOrderUsdc === null || merchant.maxDayUsdc === null) {
      throw new CommerceError("merchant_not_enabled", "Merchant is not enabled.", 409);
    }
    const gate = networkOpen(this.config, merchant.network);
    if (!gate.open) {
      log("error", "merchant.network_locked", { merchantId: merchant.id, network: merchant.network, reason: gate.reason });
      throw new CommerceError("network_not_available", "This store's payment network is not available on this service right now. Nothing was charged.", 409, { network: merchant.network });
    }
    return merchant;
  }

  /**
   * The kill-switch, seen from a quote: an unpaid quote can be paid only on the network its store uses now,
   * and only while that network is open. Otherwise it is refused before any payment requirement is issued.
   */
  private assertQuoteNetworkOpen(quote: QuoteRecord) {
    const merchant = this.merchant(quote.merchantId);
    const gate = networkOpen(this.config, quote.network);
    if (merchant.network !== quote.network || !gate.open) {
      log("warn", "quote.network_disabled", { quoteId: quote.id, merchantId: merchant.id, network: quote.network, reason: gate.open ? "store_moved" : gate.reason });
      throw new CommerceError("quote_network_disabled", `This quote was priced on ${quote.network}, which this store no longer accepts. Nothing was charged; create a new quote.`, 409, { network: quote.network, storeNetwork: merchant.network });
    }
  }

  /** The store a caller means when it names none: the environment store, else the only active one. */
  defaultMerchantId(): string {
    if (this.environmentMerchantId) return this.environmentMerchantId;
    const active = this.db.listMerchants().filter((merchant) => merchant.status === "active");
    if (active.length === 1) return active[0].id;
    throw new CommerceError("merchant_required", "merchantId is required: this service has more than one store.", 400);
  }

  /** The platform that holds this store's catalog and orders, whatever the store's status. */
  platformFor(merchantId: string): StorePlatform {
    return this.directory.clientFor(this.merchant(merchantId));
  }

  /** The Shopify client of a store, for operations that only exist there (scopes, webhooks, draft status). */
  shopifyFor(merchantId: string): ShopifyClient {
    const platform = this.platformFor(merchantId);
    // Anything but Shopify is refused, by what the client says it is: a native or WooCommerce client cast to ShopifyClient would fail far from here.
    if (platform.kind !== "shopify") throw new Error(`Store ${merchantId} is not on Shopify.`);
    return platform as ShopifyClient;
  }

  /**
   * The payout address a quote's payment must reach: the one its store had when the quote was priced.
   * Quotes older than that record use their store's current address.
   */
  recipientFor(quote: Pick<QuoteRecord, "merchantId"> & Partial<Pick<QuoteRecord, "payTo">>): string {
    return quote.payTo || this.merchant(quote.merchantId).stellarRecipient;
  }

  /**
   * The store's own caps. The daily one counts, from the start of the UTC day, what is already paid or in
   * flight plus the unpaid quotes that can still be paid, so it can refuse before a quote exists.
   */
  assertWithinLimits(merchant: MerchantRecord, usdc: number, now = new Date()) {
    // On pubnet the lower of the store's cap and the hard cap applies (networks.ts, PUBNET_HARD_CAPS), and
    // the daily amount counts only that network: testnet USDC has no value and never fills a pubnet day.
    const caps = effectiveCaps(merchant);
    const scope = { network: merchant.network, ...(caps.hardCapped ? { hardCapped: true } : {}) };
    const maxOrder = caps.maxOrderUsdc;
    if (usdc > maxOrder) throw new CommerceError("order_limit_exceeded", `This order exceeds the store's limit of ${maxOrder} USDC per order.`, 402, { limitUsdc: maxOrder, requestedUsdc: usdc, ...scope });
    const maxDay = caps.maxDayUsdc;
    const committed = this.db.committedUsdc(merchant.id, utcDayStart(now), now.toISOString(), merchant.network);
    if (committed + usdc > maxDay + 1e-9) throw new CommerceError("daily_limit_exceeded", `This order exceeds the store's limit of ${maxDay} USDC per day (UTC).`, 402, { limitUsdc: maxDay, committedUsdc: Number(committed.toFixed(7)), requestedUsdc: usdc, resetsAt: new Date(new Date(utcDayStart(now)).getTime() + 24 * 60 * 60_000).toISOString(), ...scope });
  }

  /** Testnet's Stellar RPC and Horizon (start-up protocol check). */
  get chain(): ChainReaders {
    return this.chainFor(TESTNET);
  }

  /**
   * Stellar RPC and Horizon of one network, built from the configuration unless the caller injected readers
   * (tests). Pubnet readers exist whenever their URLs are set, even with the lock closed: a pubnet payment
   * already in flight is always verified against pubnet, never against another network.
   */
  chainFor(network: string): ChainReaders {
    const known = asNetwork(network);
    let readers = this.chainReaders.get(known);
    if (!readers) {
      const endpoints = endpointsFor(this.config, known);
      if (!endpoints.rpcUrl) throw new Error(`No Stellar RPC is configured for ${known} (STELLAR_PUBNET_RPC_URL); its payments cannot be verified.`);
      // @x402/stellar bundles an older stellar-sdk; build the client from ours so XDR types match.
      readers = { rpc: new rpc.Server(endpoints.rpcUrl), horizon: createHorizonClient(endpoints.horizonUrl) };
      this.chainReaders.set(known, readers);
    }
    return readers;
  }

  /**
   * What the network must show for a quote to count as paid: the USDC of the quote's own network, to its
   * store, for its exact amount. With a full quote record it also demands that the transfer closed after
   * the quote existed and came from whoever signed the payment (review, P1): without those two, a transfer
   * of the same amount to the same store that never went through Setareh could be presented as this payment.
   * The payer is only known when the signed authorization could be read; if not, that one check is skipped.
   */
  expectedSettlement(quote: Pick<QuoteRecord, "totalUsdc" | "merchantId" | "network"> & Partial<Pick<QuoteRecord, "id" | "createdAt">>): ExpectedSettlement {
    const network = asNetwork(quote.network);
    const createdAt = quote.createdAt ? new Date(quote.createdAt) : undefined;
    return {
      asset: usdcAddressFor(network), payTo: this.recipientFor(quote), amount: usdcUnits(quote.totalUsdc), network,
      ...(createdAt && !Number.isNaN(createdAt.getTime()) ? { notBefore: createdAt } : {}),
      ...(quote.id ? { payer: this.db.getSignedPayer(quote.id) } : {}),
    };
  }

  /**
   * Reads the settled payment's transaction on Stellar RPC and Horizon once and records what both said.
   * Verified: the order may be placed. Disagree: the quote goes to manual_review and no order is created.
   * Pending: neither source contradicts it yet; the caller may retry or leave it to the settlement worker.
   */
  async verifySettlementOnce(quoteId: string, now = new Date()): Promise<VerificationResult> {
    const quote = this.db.getQuote(quoteId);
    if (!quote) throw new Error("Quote not found.");
    const payment = this.db.getPayment(quoteId);
    if (!payment) throw new Error("No settled Stellar payment exists for this quote.");
    const hash = typeof payment.stellar_transaction_hash === "string" ? payment.stellar_transaction_hash : "";
    let result: VerificationResult;
    if (!hash) {
      result = { verdict: "disagree", transactionHash: hash, reason: "no_transaction_hash", rpc: { found: false, reason: "not_found" }, horizon: { found: false, reason: "not_found" } };
    } else {
      result = await verifySettlement(this.chainFor(quote.network), hash, this.expectedSettlement(quote));
    }
    this.db.recordPaymentVerification(quoteId, verificationEvidence(result, now), result.verdict === "verified" ? now.toISOString() : null);
    if (result.verdict === "disagree") {
      // Only a payment that is still waiting to become an order is held; a created order is never reopened here.
      this.db.transitionQuote(quoteId, "payment_settled", "manual_review");
      log("warn", "payment.verification_disagree", { quoteId, transactionHash: hash, reason: result.reason, verdict: result.verdict });
    } else {
      log(result.verdict === "verified" ? "info" : "warn", `payment.verification_${result.verdict}`, { quoteId, transactionHash: hash, reason: "reason" in result ? result.reason : undefined, verdict: result.verdict });
    }
    return result;
  }

  /** In-request verification: a few quick re-reads, since a settled transaction is normally visible within seconds. */
  async verifySettlementWithRetries(quoteId: string, policy = this.config.verification ?? DEFAULT_VERIFICATION_POLICY): Promise<VerificationResult> {
    let result = await this.verifySettlementOnce(quoteId);
    for (let attempt = 1; attempt < policy.attempts && result.verdict === "pending"; attempt += 1) {
      await sleep(policy.delayMs);
      result = await this.verifySettlementOnce(quoteId);
    }
    return result;
  }

  /** The facilitator reported a settlement on a network this service does not accept; nothing is completed. */
  rejectSettlementNetwork(quoteId: string, network: string, paymentPayload: unknown) {
    if (!this.db.transitionQuote(quoteId, "payment_submitted", "manual_review")) return undefined;
    const transfer = this.signedTransfer(quoteId, paymentPayload);
    return this.db.recordPaymentAttempt({ quoteId, outcome: "unknown", errorReason: `network_mismatch:${network}`.slice(0, 200), facilitatorTransaction: null, payer: transfer?.from ?? null, amount: transfer ? transfer.amount.toString() : null, payTo: transfer?.to ?? null, signatureExpirationLedger: transfer?.signatureExpirationLedger ?? null });
  }

  /** The transfer a payload authorizes, read on its quote's network. */
  private signedTransfer(quoteId: string, paymentPayload: unknown) {
    const network = this.db.getQuote(quoteId)?.network;
    return describeSignedTransfer(paymentPayload, isStellarNetwork(network) ? network : TESTNET);
  }

  async searchCatalog(merchantId: string, query: string, limit: number) {
    const merchant = this.sellingMerchant(merchantId);
    const variants = await this.directory.clientFor(merchant).searchVariants(query, limit);
    // An estimate only: a store whose quotes would be refused for lack of a rate still shows its catalog.
    const rate = merchant.network === PUBNET && !this.fx.live ? undefined : await this.fx.current().catch(() => undefined);
    return { merchantId: merchant.id, store: merchant.shopDomain, storeName: merchant.name, products: variants.map((variant) => ({ product: variant.product, variant: { id: variant.id, title: variant.title, sku: variant.sku, price: variant.price, ...this.priceContext(variant.price, rate) }, availability: availability(variant, 1) })) };
  }

  /**
   * What a bare catalog price means: the store's currency and its estimate in USDC at the current rate.
   * Without it an agent can read "10000" as 10,000 USDC. The quote, not this estimate, fixes the amount;
   * with no rate available the catalog still answers, without the estimate.
   */
  private priceContext(price: string, rate: FxRate | undefined) {
    const amount = Number(price);
    return { currency: STORE_CURRENCY, estimatedUsdc: rate && Number.isFinite(amount) ? (amount * rate.usdcPerClp).toFixed(2) : null };
  }

  /**
   * The rate a new quote on `network` is priced with. Real money is never priced with the configured number:
   * a store on pubnet needs a live rate. And a live rate older than the limit prices nothing: the quote is
   * refused before anything is created in Shopify.
   */
  private async quoteRate(network: string): Promise<FxRate> {
    if (network === PUBNET && !this.fx.live) {
      log("error", "fx.not_live", { network, reason: "SETAREH_FX_MODE is not live" });
      throw new CommerceError("fx_rate_not_live", "This service has no live CLP/USDC rate configured, and real money is not priced with a fixed one. No quote was created.", 503, { network, meaning: "El servicio no tiene una tasa de cambio en vivo configurada y no cotiza dinero real con una tasa fija. No se creó ninguna cotización ni se cobró nada." });
    }
    try {
      return await this.fx.current();
    } catch (error) {
      if (!(error instanceof FxRateUnavailableError)) throw error;
      throw this.rateUnavailable(error.maxAgeMinutes);
    }
  }

  private rateUnavailable(maxAgeMinutes: number) {
    return new CommerceError("fx_rate_unavailable", `No CLP/USDC rate newer than ${maxAgeMinutes} minutes is available, so no quote was created. Nothing was charged; retry in a minute.`, 503, { maxAgeMinutes, meaning: `No hay una tasa de cambio CLP/USDC de menos de ${maxAgeMinutes} minutos, así que no se creó la cotización. No se cobró nada: inténtalo de nuevo en un minuto.` });
  }

  async checkAvailability(merchantId: string, variantId: string, quantity: number) {
    const merchant = this.sellingMerchant(merchantId);
    const variant = await this.directory.clientFor(merchant).getVariant(variantId);
    if (!variant) throw new Error("Variant not found in the store's catalog.");
    return { merchantId: merchant.id, product: variant.product, variantId, quantity, availability: availability(variant, quantity), checkedAt: new Date().toISOString() };
  }

  async createQuote(input: QuoteInput) {
    const merchant = this.sellingMerchant(input.merchantId);
    const shopify = this.directory.clientFor(merchant);
    // Read once, before anything exists in Shopify: the estimate and the final amount use this same rate.
    const rate = await this.quoteRate(merchant.network);
    const shippingAmount = this.config.shippingFlatClp ?? 0;
    let estimate = shippingAmount;
    for (const item of input.items) {
      const variant = await shopify.getVariant(item.variantId);
      if (!variant || !availability(variant, item.quantity).canPurchase) throw new Error(`Variant ${item.variantId} is not available for the requested quantity.`);
      estimate += Number(variant.price) * item.quantity;
    }
    // The caps are checked on the catalog prices before anything is created in Shopify: a refused quote leaves no draft behind.
    if (Number.isFinite(estimate) && estimate > 0) this.assertWithinLimits(merchant, Number((estimate * rate.usdcPerClp).toFixed(7)));
    const quoteId = randomUUID();
    const draft = await shopify.createDraftOrder({
      items: input.items, email: input.email, shippingAddress: input.shippingAddress,
      quoteId,
      // A testnet purchase still creates a real Shopify order: mark it so nobody ships it.
      test: merchant.network !== PUBNET,
      shippingLine: shippingAmount > 0 ? { title: this.config.shippingTitle ?? "Despacho Setareh", price: shippingAmount } : undefined,
    });
    const totalShopify = Number(draft.totalPrice);
    if (!Number.isFinite(totalShopify) || totalShopify <= 0) throw new Error("Shopify returned an invalid total for this quote.");
    // Stellar assets use seven decimal places; preserve the exact amount that x402 will settle.
    const totalUsdc = Number((totalShopify * rate.usdcPerClp).toFixed(7));
    const expiresAt = new Date(Date.now() + this.config.quoteTtlMinutes * 60_000).toISOString();
    // Checked again on Shopify's own total (taxes, discounts) and, with no await in between, recorded:
    // two quotes created at once cannot both fit under the same remaining daily amount.
    // The quote keeps the network its store has at this instant; a later change of network never moves it.
    let current: MerchantRecord;
    try {
      current = this.sellingMerchant(merchant.id);
      // Shopify took its time and the rate crossed the limit meanwhile: no quote is created with a rate older than that.
      if (rate.observedAt && this.fx.maxAgeMs !== null && Date.now() - new Date(rate.observedAt).getTime() > this.fx.maxAgeMs) throw this.rateUnavailable(this.fx.maxAgeMs / 60_000);
      // The store moved to another network while Shopify was answering: this rate was read for the old one.
      if (current.network !== merchant.network) throw new CommerceError("network_not_available", "This store's payment network changed while the quote was being created. Nothing was charged; create a new quote.", 409, { network: current.network });
      this.assertWithinLimits(current, totalUsdc);
    } catch (error) {
      // Shopify's total (taxes, discounts) pushed the quote over a cap after the draft existed: the refusal
      // must not leave that draft behind in the store (review, P6). Best effort; the refusal stands either way.
      try {
        await shopify.deleteDraftOrder(draft.id);
      } catch (cleanup) {
        log("warn", "quote.draft_cleanup_failed", { merchantId: merchant.id, reason: (cleanup instanceof Error ? cleanup.message : "delete failed").slice(0, 200) });
      }
      throw error;
    }
    const quote = this.db.createQuote({ id: quoteId, merchantId: merchant.id, agentKeyId: input.agentKeyId ?? null, network: current.network, payTo: current.stellarRecipient, status: "quoted", currencyShopify: draft.currencyCode, totalShopify: draft.totalPrice, currencyPayment: this.config.stellarAsset, totalUsdc: totalUsdc.toFixed(7), fxRate: rate.usdcPerClp.toString(), fxSource: rate.source, fxObservedAt: rate.observedAt, expiresAt, shippingAddressJson: JSON.stringify(input.shippingAddress), lineItemsJson: JSON.stringify(input.items), email: input.email, shopifyDraftOrderId: draft.id, idempotencyKey: `quote:${quoteId}` });
    return this.presentQuote(quote, draft.name);
  }

  getPayableQuote(quoteId: string) {
    const quote = this.db.getUsableQuote(quoteId);
    if (quote.status === "quoted") {
      this.db.updateQuoteStatus(quoteId, "payment_required");
      quote.status = "payment_required";
    }
    if (quote.status !== "payment_required") throw new Error("Quote has already been submitted for payment and cannot be charged again.");
    this.assertQuoteNetworkOpen(quote);
    const merchant = this.sellingMerchant(quote.merchantId);
    // The owner changed where the store is paid after this quote was priced: an unpaid quote is not paid to
    // the old address (it may have been replaced for a reason) nor silently moved to the new one.
    if (quote.payTo && quote.payTo !== merchant.stellarRecipient) {
      log("warn", "quote.recipient_changed", { quoteId: quote.id, merchantId: merchant.id });
      throw new CommerceError("quote_recipient_changed", "This store changed its payout address after this quote was created. Nothing was charged; create a new quote.", 409);
    }
    const { maxOrderUsdc, maxDayUsdc } = effectiveCaps(merchant);
    if (Number(quote.totalUsdc) > maxOrderUsdc) throw new CommerceError("order_limit_exceeded", `This order exceeds the store's limit of ${maxOrderUsdc} USDC per order.`, 402, { limitUsdc: maxOrderUsdc, requestedUsdc: Number(quote.totalUsdc), network: quote.network });
    // The daily cap is evaluated again at payment (review, P6): it may have been lowered since the quote was
    // created. A quote counts on the UTC day it was created, at payment as at creation, so a quote made just
    // before midnight and paid just after is judged against the day it was accepted on, not against the next.
    const at = new Date();
    const dayStart = utcDayStart(new Date(quote.createdAt));
    const dayEnd = new Date(new Date(dayStart).getTime() + 24 * 60 * 60_000).toISOString();
    // The sum already contains this quote: it is unpaid and not expired.
    const committed = this.db.committedUsdc(merchant.id, dayStart, at.toISOString(), merchant.network, dayEnd);
    if (committed > maxDayUsdc + 1e-9) throw new CommerceError("daily_limit_exceeded", `This order exceeds the store's limit of ${maxDayUsdc} USDC per day (UTC). Nothing was charged.`, 402, { limitUsdc: maxDayUsdc, committedUsdc: Number(committed.toFixed(7)), requestedUsdc: Number(quote.totalUsdc), resetsAt: dayEnd });
    return quote;
  }

  /**
   * Claims the quote for one settlement and keeps what the signed authorization says (payer, expiry),
   * so that if the process dies mid-settlement the payment can still be reconciled against the network.
   * The network is checked again here, right before the facilitator is called: a kill-switch pulled after
   * the request passed the route guard still stops it before any money moves.
   */
  markPaymentSubmitted(quoteId: string, paymentPayload?: unknown) {
    const quote = this.db.getQuote(quoteId);
    if (quote) this.assertQuoteNetworkOpen(quote);
    if (!this.db.claimPaymentSubmission(quoteId)) throw new Error("Quote is not ready for payment settlement.");
    const transfer = this.signedTransfer(quoteId, paymentPayload);
    this.db.recordPaymentAttempt({ quoteId, outcome: "submitted", errorReason: "", facilitatorTransaction: null, payer: transfer?.from ?? null, amount: transfer ? transfer.amount.toString() : null, payTo: transfer?.to ?? null, signatureExpirationLedger: transfer?.signatureExpirationLedger ?? null });
  }

  /**
   * A quote left in payment_submitted after a restart: the facilitator may or may not have settled it.
   * Moves it to payment_unknown, carrying over the submitted attempt's data for reconcile:payment.
   */
  markInterruptedSettlement(quoteId: string) {
    if (!this.db.transitionQuote(quoteId, "payment_submitted", "payment_unknown")) throw new Error("Quote is not payment_submitted.");
    const submitted = this.db.getLatestPaymentAttempt(quoteId);
    return this.db.recordPaymentAttempt({ quoteId, outcome: "unknown", errorReason: "process_interrupted", facilitatorTransaction: null, payer: submitted?.payer ?? null, amount: submitted?.amount ?? null, payTo: submitted?.payTo ?? null, signatureExpirationLedger: submitted?.signatureExpirationLedger ?? null });
  }

  /**
   * A quote left in creating_shopify_order after a restart. If Shopify already completed the draft, the
   * order is adopted; otherwise the claim is released and the order is placed again (the draft is intact).
   */
  async resumeInterruptedOrder(quoteId: string) {
    const quote = this.db.getQuote(quoteId);
    if (!quote || quote.status !== "creating_shopify_order") throw new Error("Quote is not creating_shopify_order.");
    const draft = await this.platformFor(quote.merchantId).getDraftOrder(quote.shopifyDraftOrderId);
    if (draft?.order) return this.reconcilePaidDraftOrder(quoteId);
    if (!this.db.transitionQuote(quoteId, "creating_shopify_order", "payment_settled")) throw new Error("Quote changed while resuming.");
    return this.placePaidOrder(quoteId, true);
  }

  /**
   * Records a settlement that did not succeed. Only a definite facilitator rejection frees the quote as
   * payment_failed; anything else (timeout, lost response, submitted transaction) may still have moved
   * funds, so the quote is held as payment_unknown until reconcile:payment checks the network.
   */
  recordSettlementFailure(quoteId: string, failure: { definite: boolean; reason: string; transaction?: string }, paymentPayload: unknown) {
    if (!this.db.transitionQuote(quoteId, "payment_submitted", failure.definite ? "payment_failed" : "payment_unknown")) return undefined;
    const transfer = this.signedTransfer(quoteId, paymentPayload);
    return this.db.recordPaymentAttempt({
      quoteId, outcome: failure.definite ? "failed" : "unknown", errorReason: failure.reason.slice(0, 200), facilitatorTransaction: failure.transaction ?? null,
      payer: transfer?.from ?? null, amount: transfer ? transfer.amount.toString() : null, payTo: transfer?.to ?? null,
      signatureExpirationLedger: transfer?.signatureExpirationLedger ?? null,
    });
  }

  /** Records a payment_unknown quote's settlement once reconciliation found it on-chain; it still needs verification before an order. */
  recordReconciledSettlement(quoteId: string, transactionHash: string, source = "reconcile:payment") {
    const quote = this.db.getQuote(quoteId);
    if (!quote) throw new Error("Quote not found.");
    if (quote.status !== "payment_unknown") throw new Error(`Quote is ${quote.status}, not payment_unknown.`);
    const owner = this.db.getQuoteIdByTransaction(transactionHash);
    if (owner && owner !== quoteId) throw new Error(`Transaction already settles quote ${owner}.`);
    this.db.recordPaymentSettled({ quoteId, network: quote.network, asset: this.config.stellarAsset, amount: quote.totalUsdc, payTo: this.recipientFor(quote), paymentPayloadHash: "reconciled", transactionHash, receipt: { source, transactionHash } });
  }

  /** Closes a payment_unknown quote after reconcile:payment proved nothing was, or can still be, settled. */
  markReconciledUnpaid(quoteId: string) {
    if (!this.db.transitionQuote(quoteId, "payment_unknown", "payment_failed")) throw new Error("Quote is not payment_unknown.");
  }

  recordSettlement(quoteId: string, payment: { payload: unknown; receipt: unknown; transactionHash?: string }) {
    // Deliberately not getUsableQuote: a quote may expire while its claimed settlement is in flight.
    const quote = this.db.getQuote(quoteId);
    if (!quote) throw new Error("Quote not found.");
    this.assertSettlementMatchesQuote(quote, payment.payload);
    if (quote.status !== "payment_submitted") throw new Error("Quote is not in a submitted payment state.");
    // One transaction settles one quote: a facilitator that reports another quote's hash pays for nothing new.
    const owner = payment.transactionHash ? this.db.getQuoteIdByTransaction(payment.transactionHash) : undefined;
    // Kept as an attempt, not a payment: the operator needs the reported hash and the signed transfer to find out what moved.
    const keepAttempt = (claimedBy: string) => {
      const transfer = this.signedTransfer(quoteId, payment.payload);
      this.db.recordPaymentAttempt({ quoteId, outcome: "unknown", errorReason: `transaction_claimed_by:${claimedBy}`.slice(0, 200), facilitatorTransaction: payment.transactionHash ?? null, payer: transfer?.from ?? null, amount: transfer ? transfer.amount.toString() : null, payTo: transfer?.to ?? null, signatureExpirationLedger: transfer?.signatureExpirationLedger ?? null });
    };
    if (owner && owner !== quoteId) {
      keepAttempt(owner);
      throw new Error(`Transaction already settles quote ${owner}.`);
    }
    try {
      this.db.recordPaymentSettled({ quoteId, network: quote.network, asset: this.config.stellarAsset, amount: quote.totalUsdc, payTo: this.recipientFor(quote), paymentPayloadHash: createHash("sha256").update(JSON.stringify(payment.payload)).digest("hex"), transactionHash: payment.transactionHash, receipt: payment.receipt });
    } catch (error) {
      // The lookup above let it through and the database's unique index did not: same outcome, same record.
      if (error instanceof TransactionAlreadyRecordedError) keepAttempt("another_quote");
      throw error;
    }
  }

  /** A settlement succeeded on-chain but could not be recorded; keep the quote out of every automatic path. */
  markSettlementUnrecorded(quoteId: string) {
    if (this.db.getQuote(quoteId)) this.db.markManualReview(quoteId);
  }

  async placePaidOrder(quoteId: string, userConfirmed: true) {
    const existing = this.db.getOrderByQuote(quoteId);
    if (existing) return this.presentOrder(existing);
    const quote = this.db.getUsableQuote(quoteId);
    const settled = this.db.getPayment(quoteId);
    if (!settled) throw new Error("No settled Stellar payment exists for this quote.");
    // Never on the facilitator's word alone: Stellar RPC and Horizon must both confirm the transfer first.
    if (!settled.verified_at) {
      const verification = await this.verifySettlementOnce(quoteId);
      if (verification.verdict === "disagree") throw new Error("Payment is held for manual review: the network does not confirm the reported transfer.");
      if (verification.verdict === "pending") throw new Error("Payment is not yet verified on Stellar RPC and Horizon; the order is not created until it is.");
    }
    if (!this.db.claimShopifyOrderCreation(quoteId)) {
      const completed = this.db.getOrderByQuote(quoteId);
      if (completed) return this.presentOrder(completed);
      throw new Error("Shopify order creation is already in progress for this quote.");
    }
    try {
      // The paid order is finished in the quote's own store even if that store stopped taking new quotes meanwhile.
      const shopify = this.platformFor(quote.merchantId);
      for (const item of JSON.parse(quote.lineItemsJson) as StoreLineItem[]) {
        const variant = await shopify.getVariant(item.variantId);
        if (!variant || !availability(variant, item.quantity).canPurchase) {
          this.db.updateQuoteStatus(quoteId, "out_of_stock");
          throw new Error("Inventory changed after payment. Quote requires manual review.");
        }
      }
      const shopifyOrder = await shopify.completeDraftOrder(quote.shopifyDraftOrderId);
      // Persist Shopify's irreversible side effect before any follow-up call.
      // If evidence attachment fails, this ID is enough to reconcile manually
      // without risking a second Shopify order on retry.
      const localOrder = this.db.createOrder({ quoteId, shopifyOrderId: shopifyOrder.id, shopifyOrderName: shopifyOrder.name, status: "evidence_pending" });
      const payment = this.db.getPayment(quoteId);
      if (!payment) throw new Error("Settled payment disappeared before Shopify order completion.");
      await shopify.attachPaymentEvidence(shopifyOrder.id, {
        quoteId,
        network: String(payment.network),
        asset: String(payment.asset),
        transactionHash: typeof payment.stellar_transaction_hash === "string" ? payment.stellar_transaction_hash : undefined,
      });
      this.db.updateOrderStatus(localOrder.id, "created");
      this.db.updateQuoteStatus(quoteId, "created");
      return this.presentOrder({ ...localOrder, status: "created" });
    } catch (error) {
      const order = this.db.getOrderByQuote(quoteId);
      if (order) this.db.updateOrderStatus(order.id, "manual_review");
      // A more specific outcome (out_of_stock) set above must not be overwritten by the generic one.
      this.db.transitionQuote(quoteId, "creating_shopify_order", "manual_review");
      throw error;
    }
  }

  async reconcilePaidDraftOrder(quoteId: string) {
    const quote = this.db.getQuote(quoteId);
    if (!quote) throw new Error("Quote not found.");
    const payment = this.db.getPayment(quoteId);
    if (!payment) throw new Error("No settled Stellar payment exists for this quote.");
    const shopify = this.platformFor(quote.merchantId);
    const draft = await shopify.getDraftOrder(quote.shopifyDraftOrderId);
    const shopifyOrder = draft?.order;
    if (!shopifyOrder) throw new Error("The Shopify draft has not completed to an order or cannot be read with the current app scopes.");

    const localOrder = this.db.createOrder({ quoteId, shopifyOrderId: shopifyOrder.id, shopifyOrderName: shopifyOrder.name, status: "evidence_pending" });
    if (localOrder.status === "created") return this.presentOrder(localOrder);
    try {
      await shopify.attachPaymentEvidence(shopifyOrder.id, {
        quoteId,
        network: String(payment.network),
        asset: String(payment.asset),
        transactionHash: typeof payment.stellar_transaction_hash === "string" ? payment.stellar_transaction_hash : undefined,
      });
      this.db.updateOrderStatus(localOrder.id, "created");
      this.db.updateQuoteStatus(quoteId, "created");
      return this.presentOrder({ ...localOrder, status: "created" });
    } catch (error) {
      this.db.updateOrderStatus(localOrder.id, "manual_review");
      this.db.markManualReview(quoteId);
      throw error;
    }
  }

  getOrderStatus(orderId: string) {
    const directOrder = this.db.getOrder(orderId);
    const requestedQuote = directOrder ? undefined : this.db.getQuote(orderId);
    const order = directOrder ?? (requestedQuote ? this.db.getOrderByQuote(requestedQuote.id) : undefined);
    const quote = requestedQuote ?? (order ? this.db.getQuote(order.quoteId) : undefined);
    if (!order && !quote) throw new Error("Order or quote not found.");
    const quoteId = order?.quoteId ?? quote!.id;
    const payment = this.db.getPayment(quoteId);
    return {
      status: order?.status ?? quote!.status,
      quoteId,
      merchantId: (quote ?? this.db.getQuote(quoteId))?.merchantId,
      order: order ? this.presentOrder(order).shopifyOrder : null,
      payment: payment ? {
        network: payment.network,
        asset: payment.asset,
        amount: payment.amount,
        transactionHash: payment.stellar_transaction_hash,
        valueNotice: isStellarNetwork(payment.network) ? valueNotice(payment.network) : undefined,
        settledAt: payment.settled_at,
        receipt: { status: payment.status, transactionHash: payment.stellar_transaction_hash, settledAt: payment.settled_at },
        verification: this.presentVerification(payment),
      } : null,
    };
  }

  /** Public summary of the two-source check: who confirmed the hash and when. */
  private presentVerification(payment: Record<string, unknown>) {
    const raw = typeof payment.verification_json === "string" ? payment.verification_json : "";
    let detail: { verdict?: string; reason?: string; ledger?: number; rpc?: unknown; horizon?: unknown; checkedAt?: string } = {};
    try { detail = raw ? JSON.parse(raw) as typeof detail : {}; } catch { detail = {}; }
    return { verifiedAt: payment.verified_at ?? null, verdict: detail.verdict ?? "unchecked", reason: detail.reason, ledger: detail.ledger, sources: { rpc: detail.rpc ?? null, horizon: detail.horizon ?? null }, checkedAt: detail.checkedAt };
  }

  private presentQuote(quote: QuoteRecord, draftName: string) { return { quoteId: quote.id, merchantId: quote.merchantId, status: quote.status, shopifyDraftOrder: { id: quote.shopifyDraftOrderId, name: draftName, currency: quote.currencyShopify, shipping: { title: this.config.shippingTitle ?? "Despacho Setareh", amount: (this.config.shippingFlatClp ?? 0).toFixed(2) }, total: quote.totalShopify }, payment: { network: quote.network, asset: quote.currencyPayment, amount: quote.totalUsdc, valueNotice: valueNotice(asNetwork(quote.network)), payTo: this.recipientFor(quote), expiresAt: quote.expiresAt }, exchangeRate: presentExchangeRate(quote), disclosure: "The USDC amount is fixed only until the quote expires. Ask for explicit confirmation before payment.", meaning: `El monto en USDC queda fijo sólo hasta que la cotización venza (${this.config.quoteTtlMinutes} minutos). Pide una confirmación explícita antes de pagar.` }; }
  private presentOrder(order: { id: string; quoteId: string; shopifyOrderId: string; shopifyOrderName: string; status: string }) { const payment = this.db.getPayment(order.quoteId); return { status: order.status, quoteId: order.quoteId, orderId: order.id, shopifyOrder: { id: order.shopifyOrderId, name: order.shopifyOrderName }, payment: payment ? { network: payment.network, asset: payment.asset, transactionHash: payment.stellar_transaction_hash } : null }; }

  private assertSettlementMatchesQuote(quote: QuoteRecord, payload: unknown) {
    if (!payload || typeof payload !== "object") throw new Error("Payment payload is missing its accepted requirements.");
    const accepted = (payload as { accepted?: unknown }).accepted;
    if (!accepted || typeof accepted !== "object") throw new Error("Payment payload is missing its accepted requirements.");
    const requirements = accepted as Record<string, unknown>;
    const expectedAsset = usdcAddressFor(asNetwork(quote.network));
    const expectedAmount = usdcUnits(quote.totalUsdc);
    const matches = requirements.network === quote.network
      && requirements.asset === expectedAsset
      && requirements.payTo === this.recipientFor(quote)
      && requirements.amount === expectedAmount.toString();
    if (!matches) throw new Error("Payment requirements do not match this quote.");
  }
}
