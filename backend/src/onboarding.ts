import type { AgentKeyRecord, MerchantRecord, NativeVariantRecord } from "./db.js";

/**
 * What a new native store still needs before an agent can buy from it, read from what is on record.
 * It only looks: creating the store, its link and its keys stays with the commands that already do it.
 */

export const ONBOARDING_TARGET_MINUTES = 30;

export type OnboardingStep = { step: "registered" | "payout_and_caps" | "catalog" | "agent_key"; done: boolean; at: string | null; next?: string };
export type OnboardingReport = {
  ready: boolean;
  startedAt: string | null;
  readyAt: string | null;
  /** From the store's registration to the last step it needed; null until it is ready or when its start was not recorded. */
  minutes: number | null;
  withinTarget: boolean | null;
  steps: OnboardingStep[];
};

const earliest = (dates: Array<string | null>) => dates.filter((date): date is string => date !== null).sort()[0] ?? null;

export function onboardingReport(input: {
  merchant: MerchantRecord;
  variants: NativeVariantRecord[];
  /** When the first product of the store was loaded. */
  firstProductAt: string | null;
  keys: AgentKeyRecord[];
  now?: Date;
}): OnboardingReport {
  const { merchant } = input;
  const at = (input.now ?? new Date()).toISOString();
  const configured = merchant.status === "active" && merchant.stellarRecipient !== "" && merchant.maxOrderUsdc !== null && merchant.maxDayUsdc !== null;
  const sellable = input.variants.some((variant) => variant.status === "active" && (variant.stock === null || variant.stock > 0 || variant.policy === "CONTINUE"));
  const usable = input.keys.filter((key) => key.revokedAt === null && (key.expiresAt === null || key.expiresAt > at));
  const steps: OnboardingStep[] = [
    { step: "registered", done: true, at: merchant.createdAt },
    {
      step: "payout_and_caps", done: configured, at: configured ? merchant.activatedAt : null,
      ...(configured ? {} : { next: merchant.status === "disabled" ? `The store is disabled: npm run merchant -- enable ${merchant.id}` : `Its owner opens the setup link. For a new one: npm run merchant -- setup-link ${merchant.id}` }),
    },
    {
      step: "catalog", done: sellable, at: sellable ? input.firstProductAt : null,
      ...(sellable ? {} : { next: input.variants.length > 0 ? "No product is active with stock: its owner fixes that in the panel, under Catálogo." : "Its owner uploads the product file in the panel, under Importar." }),
    },
    {
      step: "agent_key", done: usable.length > 0, at: usable.length > 0 ? earliest(input.keys.map((key) => key.createdAt)) : null,
      ...(usable.length > 0 ? {} : { next: `npm run agent-key -- create --merchant ${merchant.id} --label "<who holds it>"` }),
    },
  ];
  const ready = steps.every((step) => step.done);
  const dates = steps.map((step) => step.at);
  // With any of the dates missing there is no honest time to report.
  const readyAt = ready && dates.every((date) => date !== null) ? (dates as string[]).sort().at(-1)! : null;
  const minutes = readyAt && merchant.createdAt ? Math.round((Date.parse(readyAt) - Date.parse(merchant.createdAt)) / 6_000) / 10 : null;
  return { ready, startedAt: merchant.createdAt, readyAt, minutes, withinTarget: minutes === null ? null : minutes <= ONBOARDING_TARGET_MINUTES, steps };
}
