import { addDays, type IsoDate } from "./dates.js";
import type { Cents } from "./money.js";

/**
 * Simulated "core de cartera": the debt data a creditor sends in its placement file.
 * Relative day offsets keep the story identical whatever day the demo runs.
 */
export type CreditorId = "northbank";

export interface Creditor {
  id: CreditorId;
  name: string;
  customerServiceNumber: string;
}

export interface PlacedAccount {
  accountId: string;
  creditorId: CreditorId;
  creditorAccountLast4: string;
  product: string;
  balanceCents: Cents;
  chargeOffDate: IsoDate;
  placedDate: IsoDate;
  lastPaymentDate: IsoDate;
}

export const CREDITORS: Record<CreditorId, Creditor> = {
  northbank: { id: "northbank", name: "Northbank", customerServiceNumber: "1-800-555-0123" },
};

interface SeedAccount {
  accountId: string;
  creditorId: CreditorId;
  creditorAccountLast4: string;
  product: string;
  balanceCents: Cents;
  chargeOffDaysAgo: number;
  placedDaysAgo: number;
  lastPaymentDaysAgo: number;
}

const SEED: readonly SeedAccount[] = [
  {
    accountId: "VR-1001",
    creditorId: "northbank",
    creditorAccountLast4: "4417",
    product: "Northbank credit card",
    balanceCents: 120_000,
    chargeOffDaysAgo: 60,
    placedDaysAgo: 21,
    lastPaymentDaysAgo: 210,
  },
  {
    accountId: "VR-1002",
    creditorId: "northbank",
    creditorAccountLast4: "9032",
    product: "Northbank credit card",
    balanceCents: 86_000,
    chargeOffDaysAgo: 35,
    placedDaysAgo: 3,
    lastPaymentDaysAgo: 120,
  },
  {
    accountId: "VR-1003",
    creditorId: "northbank",
    creditorAccountLast4: "2268",
    product: "Northbank personal loan",
    balanceCents: 245_000,
    chargeOffDaysAgo: 90,
    placedDaysAgo: 40,
    lastPaymentDaysAgo: 160,
  },
  {
    accountId: "VR-1004",
    creditorId: "northbank",
    creditorAccountLast4: "7781",
    product: "Northbank credit card",
    balanceCents: 318_000,
    chargeOffDaysAgo: 120,
    placedDaysAgo: 45,
    lastPaymentDaysAgo: 300,
  },
  {
    accountId: "VR-1005",
    creditorId: "northbank",
    creditorAccountLast4: "5520",
    product: "Northbank personal loan",
    balanceCents: 475_000,
    chargeOffDaysAgo: 70,
    placedDaysAgo: 18,
    lastPaymentDaysAgo: 190,
  },
  {
    accountId: "VR-1006",
    creditorId: "northbank",
    creditorAccountLast4: "3094",
    product: "Northbank credit card",
    balanceCents: 156_000,
    chargeOffDaysAgo: 50,
    placedDaysAgo: 12,
    lastPaymentDaysAgo: 230,
  },
  {
    accountId: "VR-1007",
    creditorId: "northbank",
    creditorAccountLast4: "6612",
    product: "Northbank credit card",
    balanceCents: 64_000,
    chargeOffDaysAgo: 95,
    placedDaysAgo: 55,
    lastPaymentDaysAgo: 275,
  },
  {
    accountId: "VR-1008",
    creditorId: "northbank",
    creditorAccountLast4: "4408",
    product: "Northbank personal loan",
    balanceCents: 298_000,
    chargeOffDaysAgo: 40,
    placedDaysAgo: 9,
    lastPaymentDaysAgo: 160,
  },
];

export const DEMO_ACCOUNT_ID = "VR-1001";

function toAccount(seed: SeedAccount, today: IsoDate): PlacedAccount {
  return {
    accountId: seed.accountId,
    creditorId: seed.creditorId,
    creditorAccountLast4: seed.creditorAccountLast4,
    product: seed.product,
    balanceCents: seed.balanceCents,
    chargeOffDate: addDays(today, -seed.chargeOffDaysAgo),
    placedDate: addDays(today, -seed.placedDaysAgo),
    lastPaymentDate: addDays(today, -seed.lastPaymentDaysAgo),
  };
}

export function listPlacedAccounts(today: IsoDate): PlacedAccount[] {
  return SEED.map((seed) => toAccount(seed, today));
}

export function findPlacedAccount(accountId: string, today: IsoDate): PlacedAccount | undefined {
  const id = accountId.trim().toUpperCase();
  const seed = SEED.find((s) => s.accountId === id);
  return seed ? toAccount(seed, today) : undefined;
}
