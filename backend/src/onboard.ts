import { loadConfig } from "./config.js";
import { SetarehDatabase } from "./db.js";
import { log } from "./log.js";
import { SETUP_PATH, SETUP_TOKEN_TTL_MS, createSetupLink, validateStoreName } from "./merchant-setup.js";
import { operatorName } from "./merchant-network.js";
import { onboardingReport } from "./onboarding.js";

/**
 * Brings a new native store in, and says how long it took:
 *
 *   npm run onboard -- start <merchantId> --name "<name>"   registers the store and prints the link for its owner
 *   npm run onboard -- status <merchantId>                  what is done, what is missing and what to do next
 *
 * The clock starts when the store is registered and stops when the last of these is done: payout address and
 * caps, a product that can be sold, and an agent key. The owner does the first two in the browser.
 */
const USAGE = 'Usage: npm run onboard -- start <merchantId> --name "<name>" | status <merchantId>';

const [command, target, ...rest] = process.argv.slice(2);
const option = (name: string) => { const index = rest.indexOf(`--${name}`); return index >= 0 ? rest[index + 1] : undefined; };
const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

const config = loadConfig();
const database = new SetarehDatabase(config.databasePath);
try {
  if (!target || target.startsWith("--")) throw new Error(USAGE);
  if (command === "start") {
    const name = option("name");
    if (name === undefined || name.startsWith("--")) throw new Error(USAGE);
    const checked = validateStoreName(name);
    if (!checked.ok) throw new Error("Invalid name: 2 to 80 characters; letters, digits, spaces and simple punctuation (. , ' & - ( ) ! ?).");
    const merchant = database.createNativeMerchant({ id: target, name: checked.name });
    const issuedAt = Date.now();
    const path = createSetupLink(database, merchant.shopDomain, issuedAt, SETUP_PATH);
    log("warn", "merchant.setup_link_issued", { merchantId: merchant.id, status: merchant.status, operator: operatorName() });
    const origin = config.baseUrl?.replace(/\/+$/, "");
    print({
      started: true, merchant: merchant.id, name: merchant.name, startedAt: merchant.createdAt,
      link: `${origin ?? ""}${path}`, expiresAt: new Date(issuedAt + SETUP_TOKEN_TTL_MS).toISOString(), singleUse: true,
      notes: [
        "Send this link to the store's owner and to nobody else: whoever opens it sets where the store's money goes.",
        ...(origin ? [] : ["SETAREH_BASE_URL is not set, so this is only the path: put the service's public address in front of it."]),
        `Follow it with: npm run onboard -- status ${merchant.id}`,
      ],
    });
  } else if (command === "status") {
    const merchant = database.getMerchant(target);
    if (!merchant) throw new Error(`Merchant ${target} is not registered. ${USAGE}`);
    if (merchant.platform !== "native") throw new Error(`Store ${merchant.id} is on ${merchant.platform}; this command only follows native stores.`);
    const report = onboardingReport({ merchant, variants: database.listNativeVariants(merchant.id), firstProductAt: database.firstNativeProductAt(merchant.id), keys: database.listAgentKeys(merchant.id) });
    print({ merchant: merchant.id, name: merchant.name, network: merchant.network, ...report });
    if (!report.ready) process.exitCode = 2;
  } else {
    throw new Error(USAGE);
  }
} finally {
  database.close();
}
