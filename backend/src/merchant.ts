import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { loadConfig } from "./config.js";
import { log } from "./log.js";
import { SetarehDatabase } from "./db.js";
import { operatorName, switchMerchantNetwork } from "./merchant-network.js";
import { effectiveCaps, networkOpen } from "./networks.js";
import { SETUP_PATH, SETUP_TOKEN_TTL_MS, createSetupLink, validateStoreName } from "./merchant-setup.js";

dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../.env"), quiet: true });

/**
 * Operator command for the stores this instance serves.
 *   npm run merchant -- list
 *   npm run merchant -- limits <merchantId> --order <usdc> --day <usdc>
 *   npm run merchant -- disable <merchantId>     stops new quotes at once; payments in flight still finish
 *   npm run merchant -- enable <merchantId>      only for a store whose setup is complete
 *   npm run merchant -- network <merchantId> pubnet --confirm <merchantId>   real money; see merchant-network.ts
 *   npm run merchant -- network <merchantId> testnet                        kill-switch: at once, no confirmation
 *   npm run merchant -- rename <merchantId> --name "<name>"
 *                                                the name agents see; same rules as the setup page's name field
 *   npm run merchant -- create-native <id> --name "<name>"
 *                                                a store with no outside platform; its catalog comes from `npm run catalog`
 *   npm run merchant -- setup-link <merchantId>
 *                                                native stores only: prints the single-use link to the store's setup page
 * The payout address is deliberately not settable here: it is the store's own, entered on its setup page.
 * That holds for a native store too: `create-native` leaves it pending_setup, with no address and no caps,
 * and `setup-link` only prints the link to the page where its owner types them. The operator sends that link
 * to the owner and to nobody else: holding it is what proves ownership of a native store (a Shopify store
 * proves it by approving the app, and gets its link from that). The link is shown once, here, and never logged.
 *
 * A renamed store keeps its new name: for the store defined by the environment, SETAREH_MERCHANT_NAME
 * stops applying to it (the start log warns when the two differ). A store owner who goes through the
 * setup page again can still change it, since the form starts from the current name.
 */
const USAGE = 'Usage: npm run merchant -- list | limits <merchantId> --order <usdc> --day <usdc> | disable <merchantId> | enable <merchantId> | rename <merchantId> --name "<name>" | create-native <id> --name "<name>" | setup-link <merchantId> | network <merchantId> testnet | network <merchantId> pubnet --confirm <merchantId>';

const [command, ...rest] = process.argv.slice(2);
const positional = rest.filter((value, index) => !value.startsWith("--") && !rest[index - 1]?.startsWith("--"));
const target = positional[0];
const option = (name: string) => { const index = rest.indexOf(`--${name}`); return index >= 0 ? rest[index + 1] : undefined; };
const amount = (name: string) => { const index = rest.indexOf(`--${name}`); const value = index >= 0 ? Number(rest[index + 1]) : Number.NaN; return Number.isFinite(value) && value > 0 ? value : undefined; };
/** Enough of the address to recognize it, never the whole of it in a terminal that may be recorded. */
const shortAddress = (address: string) => (address ? `${address.slice(0, 4)}…${address.slice(-4)}` : null);

const config = loadConfig();
const database = new SetarehDatabase(config.databasePath);
try {
  const describe = (id: string) => {
    const merchant = database.getMerchant(id);
    if (!merchant) throw new Error(`Merchant ${id} is not registered. Run: npm run merchant -- list`);
    const caps = effectiveCaps(merchant);
    return {
      id: merchant.id, name: merchant.name, nameSetByOperator: merchant.nameSetByOperator, shopDomain: merchant.shopDomain, status: merchant.status, network: merchant.network, networkOpen: networkOpen(config, merchant.network).open,
      configuredBy: merchant.configuredBy, payoutAddress: shortAddress(merchant.stellarRecipient), maxOrderUsdc: merchant.maxOrderUsdc, maxDayUsdc: merchant.maxDayUsdc,
      // On pubnet the hard caps apply on top of the store's own.
      ...(caps.hardCapped ? { appliedCaps: { maxOrderUsdc: caps.maxOrderUsdc, maxDayUsdc: caps.maxDayUsdc } } : {}),
      activeAgentKeys: database.listAgentKeys(merchant.id).filter((key) => !key.revokedAt).length,
    };
  };
  if (command === "list") {
    process.stdout.write(`${JSON.stringify({ pubnetLock: config.pubnetAllowed ? "open" : "closed", merchants: database.listMerchants().map((merchant) => describe(merchant.id)) }, null, 2)}\n`);
  } else if (command === "limits") {
    const order = amount("order");
    const day = amount("day");
    if (!target || order === undefined || day === undefined) throw new Error(USAGE);
    if (day < order) throw new Error("The per-day cap cannot be lower than the per-order cap.");
    describe(target);
    database.setMerchantLimits(target, { maxOrderUsdc: order, maxDayUsdc: day });
    process.stdout.write(`${JSON.stringify({ updated: true, ...describe(target) }, null, 2)}\n`);
  } else if (command === "disable" || command === "enable") {
    if (!target) throw new Error(USAGE);
    const merchant = database.getMerchant(target);
    if (!merchant) throw new Error(`Merchant ${target} is not registered. Run: npm run merchant -- list`);
    if (command === "enable" && (!merchant.stellarRecipient || merchant.maxOrderUsdc === null || merchant.maxDayUsdc === null)) throw new Error("This store has not finished its setup (payout address and caps); it cannot be enabled by hand.");
    database.setMerchantStatus(target, command === "disable" ? "disabled" : "active");
    process.stdout.write(`${JSON.stringify({ updated: true, ...describe(target) }, null, 2)}\n`);
  } else if (command === "network") {
    const wanted = positional[1];
    if (!target || !wanted) throw new Error(USAGE);
    const report = await switchMerchantNetwork({ db: database, config, merchantId: target, target: wanted.startsWith("stellar:") ? wanted : `stellar:${wanted}`, confirm: option("confirm") });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (command === "rename") {
    const name = option("name");
    if (!target || name === undefined || name.startsWith("--")) throw new Error(USAGE);
    const checked = validateStoreName(name);
    if (!checked.ok) throw new Error(`Invalid name: 2 to 80 characters; letters, digits, spaces and simple punctuation (. , ' & - ( ) ! ?).`);
    const before = describe(target);
    database.setMerchantName(target, checked.name);
    log("info", "merchant.display_name_changed", { merchantId: target, action: before.configuredBy === "env" ? "pinned_over_environment" : "owner_store" });
    // Say plainly what decides the name from now on, instead of letting a restart look like it undid this.
    const note = before.configuredBy === "env"
      ? "Defined by this instance's environment: this name now wins over SETAREH_MERCHANT_NAME on every start. Update that variable too to keep them consistent."
      : "Configured by the store owner: the name stays until the owner saves the setup page again.";
    process.stdout.write(`${JSON.stringify({ updated: true, previousName: before.name, ...describe(target), note }, null, 2)}\n`);
  } else if (command === "create-native") {
    const name = option("name");
    if (!target || name === undefined || name.startsWith("--")) throw new Error(USAGE);
    const checked = validateStoreName(name);
    if (!checked.ok) throw new Error(`Invalid name: 2 to 80 characters; letters, digits, spaces and simple punctuation (. , ' & - ( ) ! ?).`);
    const created = database.createNativeMerchant({ id: target, name: checked.name });
    process.stdout.write(`${JSON.stringify({ created: true, platform: created.platform, ...describe(created.id), note: "The store cannot sell yet: it has no payout address and no caps, and those are entered by the store, not by this command. Its catalog is loaded with: npm run catalog -- import <id> --file <path.csv>" }, null, 2)}\n`);
  } else if (command === "setup-link") {
    if (!target) throw new Error(USAGE);
    const merchant = database.getMerchant(target);
    if (!merchant) throw new Error(`Merchant ${target} is not registered. Run: npm run merchant -- list`);
    // A Shopify store's link comes from its owner's consent in Shopify; one issued here would skip that proof.
    if (merchant.platform !== "native") throw new Error(`Store ${merchant.id} is on Shopify: its setup link is issued when its owner approves the app there (/shopify/install?shop=${merchant.shopDomain}), never by this command.`);
    const issuedAt = Date.now();
    const path = createSetupLink(database, merchant.shopDomain, issuedAt, SETUP_PATH);
    log("warn", "merchant.setup_link_issued", { merchantId: merchant.id, status: merchant.status, operator: operatorName() });
    const origin = config.baseUrl?.replace(/\/+$/, "");
    const notes = [
      "Send this link to the store's owner and to nobody else: whoever opens it sets where the store's money goes. It works once, and a new link cancels this one.",
      ...(origin ? [] : ["SETAREH_BASE_URL is not set, so this is only the path: put the service's public address in front of it."]),
      ...(merchant.stellarRecipient ? ["This store already has a payout address: saving the page replaces it and the caps."] : []),
      ...(merchant.status === "disabled" ? ["This store is disabled: saving the page activates it again."] : []),
    ];
    process.stdout.write(`${JSON.stringify({ issued: true, merchant: merchant.id, name: merchant.name, status: merchant.status, link: `${origin ?? ""}${path}`, expiresAt: new Date(issuedAt + SETUP_TOKEN_TTL_MS).toISOString(), singleUse: true, notes }, null, 2)}\n`);
  } else {
    throw new Error(USAGE);
  }
} finally {
  database.close();
}
