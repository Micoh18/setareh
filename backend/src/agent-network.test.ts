import assert from "node:assert/strict";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { USDC_PUBNET_ADDRESS, USDC_TESTNET_ADDRESS } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { checkSetup, payQuote } from "./agent-wallet.js";
import { PUBNET, TESTNET } from "./networks.js";

test("agent: with real money nothing above 5 USDC is signed, even if agent.env was edited to allow more", async () => {
  const requests: string[] = [];
  const challenge = (network: string, asset: string) => (async (input: string | URL | Request) => {
    requests.push(String(input));
    const required = { x402Version: 2, resource: { url: "https://api.example.test/v1/quotes/q/pay-and-place" }, accepts: [{ scheme: "exact", network, asset, amount: "50000001", payTo: Keypair.random().publicKey(), maxTimeoutSeconds: 60, extra: {} }] };
    return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(required)).toString("base64url") } });
  }) as typeof fetch;
  const outcome = await payQuote({ apiUrl: "https://otro.example.test", quoteId: "11111111-1111-4111-8111-111111111111", secret: Keypair.random().secret(), maxUsdc: 100, network: PUBNET, rpcUrl: "http://rpc.invalid", fetchImpl: challenge(PUBNET, USDC_PUBNET_ADDRESS) });
  assert.equal(outcome.outcome, "refused_locally");
  assert.match((outcome as { message: string }).message, /exceeds the local 5 USDC/);
  assert.equal(requests.length, 1, "nothing was signed: no second request");

  const detail = async (network?: string) => (await checkSetup({ file: "agent.env", network, maxUsdc: "100" })).checks.find((check) => check.name === "AGENT_MAX_USDC")!.detail;
  assert.match(await detail(PUBNET), /Tope local 5 USDC/, "the check reports the limit that applies");
  assert.match(await detail(), /Tope local 100 USDC/, "testnet keeps the person's own limit");
});

/** D4 · The buyer agent signs only on the network its agent.env allows. No request leaves this process. */

test("agent: refuses to sign a pubnet quote unless agent.env says AGENT_NETWORK=stellar:pubnet, and never echoes the secret", async () => {
  const secret = Keypair.random().secret();
  const requests: string[] = [];
  const challenge = (network: string, asset: string) => async (input: string | URL | Request) => {
    requests.push(String(input));
    const required = { x402Version: 2, resource: { url: "https://api.example.test/v1/quotes/q/pay-and-place" }, accepts: [{ scheme: "exact", network, asset, amount: "30000000", payTo: Keypair.random().publicKey(), maxTimeoutSeconds: 60, extra: {} }] };
    return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(required)).toString("base64url") } });
  };
  const refused = await payQuote({ apiUrl: "https://api.example.test", quoteId: "11111111-1111-4111-8111-111111111111", secret, maxUsdc: 10, fetchImpl: challenge(PUBNET, USDC_PUBNET_ADDRESS) as typeof fetch });
  assert.equal(refused.outcome, "refused_locally");
  assert.match((refused as { meaning: string }).meaning, /USDC real/);
  assert.match((refused as { meaning: string }).meaning, /AGENT_NETWORK=stellar:pubnet/);
  assert.equal(requests.length, 1, "nothing was signed: no second request");
  assert.ok(!JSON.stringify(refused).includes(secret), "the secret never appears in the answer");

  const testnetForPubnetWallet = await payQuote({ apiUrl: "https://api.example.test", quoteId: "11111111-1111-4111-8111-111111111111", secret, maxUsdc: 10, network: PUBNET, rpcUrl: "http://rpc.invalid", fetchImpl: challenge(TESTNET, USDC_TESTNET_ADDRESS) as typeof fetch });
  assert.equal(testnetForPubnetWallet.outcome, "refused_locally", "a wallet set for pubnet signs nowhere else");
  const wrongAsset = await payQuote({ apiUrl: "https://api.example.test", quoteId: "11111111-1111-4111-8111-111111111111", secret, maxUsdc: 10, network: PUBNET, rpcUrl: "http://rpc.invalid", fetchImpl: challenge(PUBNET, USDC_TESTNET_ADDRESS) as typeof fetch });
  assert.equal(wrongAsset.outcome, "refused_locally", "and only for pubnet's own USDC");
  const noRpc = await payQuote({ apiUrl: "https://api.example.test", quoteId: "11111111-1111-4111-8111-111111111111", secret, maxUsdc: 10, network: PUBNET, fetchImpl: challenge(PUBNET, USDC_PUBNET_ADDRESS) as typeof fetch });
  assert.match((noRpc as { message: string }).message, /AGENT_STELLAR_RPC_URL/);

  const setup = await checkSetup({ file: "agent.env", network: PUBNET });
  assert.deepEqual(setup.checks.filter((check) => check.name.startsWith("AGENT_NETWORK") || check.name === "AGENT_STELLAR_RPC_URL").map((check) => [check.name, check.ok]), [["AGENT_NETWORK", true], ["AGENT_STELLAR_RPC_URL", false]]);
  assert.match(setup.checks.find((check) => check.name === "AGENT_NETWORK")!.detail, /USDC real/);
});

test("agent: a dropped connection during payment returns failed_after_payment_attempt, not a bare throw", async () => {
  const secret = Keypair.random().secret();
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    if (calls > 1) throw new TypeError("fetch failed");
    const required = { x402Version: 2, resource: { url: "https://api.example.test/v1/quotes/q/pay-and-place" }, accepts: [{ scheme: "exact", network: TESTNET, asset: USDC_TESTNET_ADDRESS, amount: "100000000", payTo: Keypair.random().publicKey(), maxTimeoutSeconds: 60, extra: {} }] };
    return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(required)).toString("base64url") } });
  }) as typeof fetch;
  const waits: number[] = [];
  const outcome = await payQuote({ apiUrl: "https://api.example.test", quoteId: "11111111-1111-4111-8111-111111111111", secret, maxUsdc: 20, fetchImpl, sleep: async (ms) => { waits.push(ms); } });
  assert.equal(outcome.outcome, "failed_after_payment_attempt");
  assert.equal(waits.length, 8, "it asked for the quote's status eight times before giving up");
  assert.match("message" in outcome ? outcome.message : "", /no se pudo consultar el estado/);
  assert.equal("httpStatus" in outcome && outcome.httpStatus, 0);
  assert.match("meaning" in outcome ? outcome.meaning : "", /No pagues de nuevo ni pidas otro quote/);
  assert.equal(JSON.stringify(outcome).includes(secret), false);
});

const challengeThenDrop = (statusOf: (check: number) => unknown, cause?: { code: string }) => {
  let posts = 0, checks = 0;
  const seen: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = input instanceof Request ? input.method : init?.method ?? "GET";
    seen.push(`${method} ${new URL(url).pathname}`);
    if (method === "GET") { checks += 1; return Response.json(statusOf(checks)); }
    posts += 1;
    if (posts > 1) throw Object.assign(new TypeError("fetch failed"), cause ? { cause } : {});
    const required = { x402Version: 2, resource: { url: "https://api.example.test/v1/quotes/q/pay-and-place" }, accepts: [{ scheme: "exact", network: TESTNET, asset: USDC_TESTNET_ADDRESS, amount: "100000000", payTo: Keypair.random().publicKey(), maxTimeoutSeconds: 60, extra: {} }] };
    return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(required)).toString("base64url") } });
  }) as typeof fetch;
  return { fetchImpl, seen };
};

test("agent: when the answer to a paid request is lost, it reads the quote's status and reports the order that exists", async () => {
  const secret = Keypair.random().secret();
  const quoteId = "11111111-1111-4111-8111-111111111111";
  // The order appears on the third look, as it does while Setareh is still creating it in Shopify.
  const { fetchImpl, seen } = challengeThenDrop((check) => check < 3 ? { status: "creating_shopify_order", order: null } : { status: "created", order: { name: "#1018" } });
  const outcome = await payQuote({ apiUrl: "https://api.example.test", quoteId, secret, maxUsdc: 20, agentKey: "sak_test", fetchImpl, sleep: async () => {} });
  assert.equal(outcome.outcome, "created");
  assert.equal("recoveredFrom" in outcome && outcome.recoveredFrom, "connection_lost");
  assert.match("meaning" in outcome ? outcome.meaning ?? "" : "", /Se cobró una sola vez/);
  assert.deepEqual((outcome as { order: unknown }).order, { status: "created", order: { name: "#1018" } });
  assert.equal(seen.filter((line) => line === `GET /v1/orders/${quoteId}`).length, 3);
  assert.equal(seen.filter((line) => line.startsWith("POST")).length, 2, "it never sent a second signed request");
  assert.equal(JSON.stringify(outcome).includes(secret), false);
});

test("agent: when no order shows up after a lost answer, it says so with the cause and the last status it read", async () => {
  const secret = Keypair.random().secret();
  const { fetchImpl } = challengeThenDrop(() => ({ status: "payment_submitted", order: null }), { code: "ECONNRESET" });
  const outcome = await payQuote({ apiUrl: "https://api.example.test", quoteId: "11111111-1111-4111-8111-111111111111", secret, maxUsdc: 20, fetchImpl, sleep: async () => {} });
  assert.equal(outcome.outcome, "failed_after_payment_attempt");
  assert.match("message" in outcome ? outcome.message : "", /fetch failed \(ECONNRESET\); último estado del quote: payment_submitted/);
  assert.match("meaning" in outcome ? outcome.meaning ?? "" : "", /No pagues de nuevo ni pidas otro quote/);
});

test("agent: a wallet without enough USDC never signs, and the answer says so at once instead of warning about a charge", async () => {
  const secret = Keypair.random().secret();
  // Setareh answers both unpaid requests with the challenge; the simulation of the transfer is what fails.
  let posts = 0;
  const unpaidOnly = (async (input: string | URL | Request, init?: RequestInit) => {
    posts += 1;
    if (posts > 2) throw new Error("a signed request must not leave");
    return challengeThenDrop(() => ({})).fetchImpl(input, init);
  }) as typeof fetch;
  const original = ExactStellarScheme.prototype.createPaymentPayload;
  ExactStellarScheme.prototype.createPaymentPayload = async () => { throw new Error("Stellar account G… has insufficient balance for asset C…"); };
  try {
    const waits: number[] = [];
    const outcome = await payQuote({ apiUrl: "https://api.example.test", quoteId: "11111111-1111-4111-8111-111111111111", secret, maxUsdc: 20, fetchImpl: unpaidOnly, sleep: async (ms) => { waits.push(ms); } });
    assert.equal(outcome.outcome, "refused_locally");
    assert.match("meaning" in outcome ? outcome.meaning ?? "" : "", /no tiene USDC suficiente.*no firmó nada/);
    assert.equal(waits.length, 0, "it did not go looking for a charge");
    assert.equal(posts, 2);
  } finally {
    ExactStellarScheme.prototype.createPaymentPayload = original;
  }
});
