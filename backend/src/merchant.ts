import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { loadConfig } from "./config.js";
import { log } from "./log.js";
import { SetarehDatabase } from "./db.js";
import { operatorName, switchMerchantNetwork } from "./merchant-network.js";
import { effectiveCaps, networkOpen } from "./networks.js";
import { SETUP_PATH, SETUP_TOKEN_TTL_MS, createSetupLink, validateStoreName } from "./merchant-setup.js";
import { tokenCipherFromEnvironment } from "./token-cipher.js";
import { parseWooCommerceCredentials, readWooCommerceCredentialsFile, registerWooCommerceStore, replaceWooCommerceCredentials, type WooCommerceCredentials } from "./woocommerce-store.js";
import { PANEL_LOGIN_MAX_TTL_MS, PANEL_LOGIN_TTL_MS, createPanelLink } from "./panel-session.js";

dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../.env"), quiet: true });

/**
 * Operator command for the stores this instance serves.
 *   npm run merchant -- list
 *   npm run merchant -- limits <merchantId> --order <usdc> --day <usdc>
 *   npm run merchant -- disable <merchantId>     stops new quotes at once; payments in flight still finish
 *   npm run merchant -- enable <merchantId>      only for a store whose setup is complete
 *   npm run merchant -- network <merchantId> pubnet --confirm <merchantId> [--payout <G...>]
 *                                                real money; see merchant-network.ts. --payout sets the account that
 *                                                receives the pubnet payments, when it is not the testnet one
 *   npm run merchant -- network <merchantId> testnet                        kill-switch: at once, no confirmation
 *   npm run merchant -- rename <merchantId> --name "<name>"
 *                                                the name agents see; same rules as the setup page's name field
 *   npm run merchant -- create-native <id> --name "<name>"
 *                                                a store with no outside platform; its catalog comes from `npm run catalog`
 *   npm run merchant -- create-woocommerce <id> --name "<name>" --url https://<store> [--credentials-file <path>] [--skip-check]
 *                                                a store whose catalog and orders stay in its own WooCommerce
 *   npm run merchant -- woocommerce-credentials <merchantId> [--credentials-file <path>] [--skip-check]
 *                                                replaces the REST API key of a WooCommerce store; its address stays
 *   npm run merchant -- setup-link <merchantId>
 *                                                native and WooCommerce stores: prints the single-use link to the store's setup page
 *   npm run merchant -- panel-link <merchantId> [--minutes <n>]
 *                                                native stores only: prints a single-use link that opens the store's panel
 *                                                (catalog, orders); valid one hour unless --minutes says otherwise
 *   npm run merchant -- panel-link <merchantId> --revoke <merchantId>
 *                                                ends every open panel session of the store and cancels its unused links
 * The payout address is deliberately not settable here: it is the store's own, entered on its setup page.
 * That holds for a native store too: `create-native` leaves it pending_setup, with no address and no caps,
 * and `setup-link` only prints the link to the page where its owner types them. The operator sends that link
 * to the owner and to nobody else: holding it is what proves ownership of a native store (a Shopify store
 * proves it by approving the app, and gets its link from that). The link is shown once, here, and never logged.
 *
 * A WooCommerce store is registered with the REST API key its owner generated (WooCommerce > Settings >
 * Advanced > REST API, Read/Write). The consumer key and the consumer secret are read from standard input,
 * the key on the first line and the secret on the second, or from the file named by --credentials-file with
 * the same two lines: never from the command line, where the shell history and the process list would keep
 * them. They are stored encrypted (SETAREH_TOKEN_ENCRYPTION_KEY) and never printed. Before anything is saved
 * the store is asked whether the key works and whether it sells in CLP; --skip-check leaves that for
 * `npm run doctor -- --verify`. Like a native store it starts pending_setup and gets its link from `setup-link`.
 *
 * A renamed store keeps its new name: for the store defined by the environment, SETAREH_MERCHANT_NAME
 * stops applying to it (the start log warns when the two differ). A store owner who goes through the
 * setup page again can still change it, since the form starts from the current name.
 */
const USAGE = 'Usage: npm run merchant -- list | limits <merchantId> --order <usdc> --day <usdc> | disable <merchantId> | enable <merchantId> | rename <merchantId> --name "<name>" | create-native <id> --name "<name>" | create-woocommerce <id> --name "<name>" --url https://<store> [--credentials-file <path>] [--skip-check] (consumer key and secret on standard input, one per line) | woocommerce-credentials <merchantId> [--credentials-file <path>] [--skip-check] | setup-link <merchantId> | network <merchantId> testnet | network <merchantId> pubnet --confirm <merchantId> [--payout <G...>] | panel-link <merchantId> [--minutes <n>] | panel-link <merchantId> --revoke <merchantId>';

const [command, ...rest] = process.argv.slice(2);
/** Options that stand alone: what follows one of them is not its value. */
const FLAGS = new Set(["--skip-check"]);
const positional = rest.filter((value, index) => !value.startsWith("--") && !(rest[index - 1]?.startsWith("--") && !FLAGS.has(rest[index - 1])));
const target = positional[0];
const option = (name: string) => { const index = rest.indexOf(`--${name}`); return index >= 0 ? rest[index + 1] : undefined; };
const amount = (name: string) => { const index = rest.indexOf(`--${name}`); const value = index >= 0 ? Number(rest[index + 1]) : Number.NaN; return Number.isFinite(value) && value > 0 ? value : undefined; };
/** Enough of the address to recognize it, never the whole of it in a terminal that may be recorded. */
const shortAddress = (address: string) => (address ? `${address.slice(0, 4)}…${address.slice(-4)}` : null);

/**
 * The consumer key and secret of a WooCommerce store, from the named file or from standard input. At a
 * terminal each is asked for with the typing hidden; piped, the two lines are read as they come.
 */
async function wooCommerceCredentials(): Promise<WooCommerceCredentials> {
  // Checked before anything is read: a key pasted after the command would otherwise sit in the shell history unnoticed.
  if (rest.some((value) => /^c[ks]_[0-9a-f]{16,}$/i.test(value))) throw new Error("The consumer key and secret are never passed on the command line. Pipe them on standard input, one per line, or use --credentials-file <path>.");
  const file = option("credentials-file");
  if (rest.includes("--credentials-file")) {
    if (!file || file.startsWith("--")) throw new Error(USAGE);
    return readWooCommerceCredentialsFile(file);
  }
  if (!process.stdin.isTTY) {
    let text = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) text += chunk;
    return parseWooCommerceCredentials(text);
  }
  const hidden = createInterface({ input: process.stdin, output: new Writable({ write: (_chunk, _encoding, done) => done() }), terminal: true });
  const ask = (label: string) => new Promise<string>((answer) => { process.stderr.write(`${label} (hidden): `); hidden.question("", (line) => { process.stderr.write("\n"); answer(line); }); });
  try {
    return parseWooCommerceCredentials(`${await ask("Consumer key")}\n${await ask("Consumer secret")}`);
  } finally { hidden.close(); }
}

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
      // For a WooCommerce store `shopDomain` is its id; where it really is, is this. Never its key.
      ...(merchant.platform === "woocommerce" ? { platform: merchant.platform, storeUrl: database.getWooCommerceStore(merchant.id)?.storeUrl ?? null } : {}),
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
    const payout = option("payout");
    // A --payout with nothing after it must not open the store with the account it already had.
    if (rest.includes("--payout") && !payout) throw new Error(USAGE);
    const report = await switchMerchantNetwork({ db: database, config, merchantId: target, target: wanted.startsWith("stellar:") ? wanted : `stellar:${wanted}`, confirm: option("confirm"), payout });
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
  } else if (command === "create-woocommerce") {
    const name = option("name");
    const url = option("url");
    if (!target || name === undefined || name.startsWith("--") || url === undefined || url.startsWith("--")) throw new Error(USAGE);
    const checked = validateStoreName(name);
    if (!checked.ok) throw new Error(`Invalid name: 2 to 80 characters; letters, digits, spaces and simple punctuation (. , ' & - ( ) ! ?).`);
    const skipCheck = rest.includes("--skip-check");
    const registered = await registerWooCommerceStore(database, tokenCipherFromEnvironment(), { id: target, name: checked.name, storeUrl: url, credentials: await wooCommerceCredentials(), skipCheck });
    const note = `The store cannot sell yet: it has no payout address and no caps, and those are entered by the store, not by this command. Issue its link with: npm run merchant -- setup-link ${registered.merchant.id}`;
    process.stdout.write(`${JSON.stringify({ created: true, ...describe(registered.merchant.id), storeChecked: registered.checked ?? "skipped (--skip-check): run npm run doctor -- --verify once the store is active", credentials: "stored encrypted", note }, null, 2)}\n`);
  } else if (command === "woocommerce-credentials") {
    if (!target) throw new Error(USAGE);
    describe(target);
    const skipCheck = rest.includes("--skip-check");
    const replaced = await replaceWooCommerceCredentials(database, tokenCipherFromEnvironment(), { id: target, credentials: await wooCommerceCredentials(), skipCheck });
    log("warn", "merchant.woocommerce_credentials_replaced", { merchantId: replaced.merchant.id, operator: operatorName() });
    process.stdout.write(`${JSON.stringify({ updated: true, ...describe(replaced.merchant.id), storeChecked: replaced.checked ?? "skipped (--skip-check)", credentials: "stored encrypted", note: "A running service uses the new key from its next call to this store; no restart is needed." }, null, 2)}\n`);
  } else if (command === "setup-link") {
    if (!target) throw new Error(USAGE);
    const merchant = database.getMerchant(target);
    if (!merchant) throw new Error(`Merchant ${target} is not registered. Run: npm run merchant -- list`);
    // A Shopify store's link comes from its owner's consent in Shopify; one issued here would skip that proof.
    // A WooCommerce store has no such consent to give: like a native one, its owner is whoever the operator hands the link to.
    if (merchant.platform === "shopify") throw new Error(`Store ${merchant.id} is on Shopify: its setup link is issued when its owner approves the app there (/shopify/install?shop=${merchant.shopDomain}), never by this command.`);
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
  } else if (command === "panel-link") {
    if (!target) throw new Error(USAGE);
    const merchant = database.getMerchant(target);
    if (!merchant) throw new Error(`Merchant ${target} is not registered. Run: npm run merchant -- list`);
    // A Shopify store is run from Shopify's own admin; there is nothing of it in the panel.
    if (merchant.platform !== "native") throw new Error(`Store ${merchant.id} is on ${merchant.platform}: the panel only serves native stores.`);
    if (rest.includes("--revoke")) {
      // The id is typed twice, as for a change of network: this throws the owner out of a panel they may be using.
      if (option("revoke") !== merchant.id) throw new Error(`To end every panel session of this store, repeat its id: npm run merchant -- panel-link ${merchant.id} --revoke ${merchant.id}`);
      const ended = database.revokePanelSessions(merchant.id);
      log("warn", "panel.sessions_revoked", { merchantId: merchant.id, amount: ended, operator: operatorName() });
      process.stdout.write(`${JSON.stringify({ revoked: true, merchant: merchant.id, sessionsEnded: ended, note: "Unused panel links of this store were cancelled too. The owner needs a new link to enter again." }, null, 2)}\n`);
    } else {
      // The panel shows orders and changes prices; a store that never finished its setup has neither, and enters through its setup link.
      if (merchant.status === "pending_setup") throw new Error(`Store ${merchant.id} has not finished its setup. Send its owner the setup link instead (npm run merchant -- setup-link ${merchant.id}): saving that page opens the panel.`);
      const minutesText = option("minutes");
      const minutes = minutesText === undefined ? PANEL_LOGIN_TTL_MS / 60_000 : Number(minutesText);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes * 60_000 > PANEL_LOGIN_MAX_TTL_MS) throw new Error(`--minutes must be a whole number between 1 and ${PANEL_LOGIN_MAX_TTL_MS / 60_000}.`);
      const issuedAt = Date.now();
      const path = createPanelLink(database, merchant.id, issuedAt, minutes * 60_000);
      log("warn", "panel.link_issued", { merchantId: merchant.id, status: merchant.status, operator: operatorName() });
      const origin = config.baseUrl?.replace(/\/+$/, "");
      const notes = [
        "Send this link to the store's owner and to nobody else: whoever opens it can change the store's prices and stock and read its orders, with the buyers' addresses. It works once, and a new link cancels this one.",
        "It cannot change where the store's money goes: that takes a setup link (npm run merchant -- setup-link).",
        ...(origin ? [] : ["SETAREH_BASE_URL is not set, so this is only the path: put the service's public address in front of it."]),
        ...(merchant.status === "disabled" ? ["This store is disabled: its owner can enter and edit, but nobody can buy until it is enabled."] : []),
      ];
      process.stdout.write(`${JSON.stringify({ issued: true, merchant: merchant.id, name: merchant.name, status: merchant.status, link: `${origin ?? ""}${path}`, expiresAt: new Date(issuedAt + minutes * 60_000).toISOString(), singleUse: true, openSessions: database.countPanelSessions(merchant.id), notes }, null, 2)}\n`);
    }
  } else {
    throw new Error(USAGE);
  }
} finally {
  database.close();
}
