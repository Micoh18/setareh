import assert from "node:assert/strict";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { USDC_PUBNET_ADDRESS, USDC_TESTNET_ADDRESS } from "@x402/stellar";
import { checkSetup, payQuote } from "./agent-wallet.js";
import { PUBNET, TESTNET } from "./networks.js";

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
  const outcome = await payQuote({ apiUrl: "https://api.example.test", quoteId: "11111111-1111-4111-8111-111111111111", secret, maxUsdc: 20, fetchImpl });
  assert.equal(outcome.outcome, "failed_after_payment_attempt");
  assert.equal("httpStatus" in outcome && outcome.httpStatus, 0);
  assert.match("meaning" in outcome ? outcome.meaning : "", /No pagues de nuevo ni pidas otro quote/);
  assert.equal(JSON.stringify(outcome).includes(secret), false);
});
