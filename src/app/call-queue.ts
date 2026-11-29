import type { BackendSystems } from "../adapters/systems.js";
import { AGENCY } from "../domain/agency.js";
import type { AccountAssessment } from "../domain/assessment.js";
import { decideContact, localClock, rankQueue, type ContactDecision, type QueueStatus } from "../domain/contact-strategy.js";
import { fullName, type CustomerProfile } from "../domain/crm.js";
import { spokenDate, todayIn, type IsoDate } from "../domain/dates.js";
import { formatUsd } from "../domain/money.js";
import { CREDITORS, type PlacedAccount } from "../domain/portfolio.js";
import { describeContact } from "./agent-views.js";

/**
 * The call queue the collector console shows: the contact strategy's decision for every placed account, joined
 * with what the portfolio core and the CRM know about it. Values arrive formatted for display.
 */
export interface QueueEntryView {
  rank: number | null;
  accountId: string;
  status: QueueStatus;
  priority: number;
  /** Why the account is where it is in the queue, most important first. */
  reasons: string[];
  /** Why it cannot be called now. */
  blockedReason: string | null;
  nextAttempt: string | null;
  checks: Array<{ id: string; label: string; passed: boolean; detail: string }>;
  customer: {
    fullName: string;
    firstName: string;
    city: string;
    state: string;
    localTime: string;
    phone: string;
    email: string;
    dateOfBirth: IsoDate;
    zipCode: string;
    yearsWithCreditor: number;
    notes: string[];
  };
  account: {
    creditor: string;
    product: string;
    balance: string;
    chargedOffOn: string;
    placedDaysAgo: number;
    lastPaymentOn: string;
  };
  /** Most recent first. */
  history: string[];
  signals: {
    brokenPromisesLast30Days: number;
    payCycle: string;
    income: string;
    hardshipReported: boolean;
    propensity: string;
  };
}

export interface QueueView {
  asOf: string;
  /** "Friday, November 13 · 10:30 AM ET" */
  asOfLabel: string;
  creditor: string;
  entries: QueueEntryView[];
}

interface Loaded {
  account: PlacedAccount;
  profile: CustomerProfile;
  assessment: AccountAssessment;
}

const INCOME: Record<AccountAssessment["facts"]["incomePattern"], string> = {
  variable: "Variable",
  regular: "Regular",
  unknown: "Unknown",
};

function toView(loaded: Loaded, decision: ContactDecision & { rank?: number }, today: IsoDate): QueueEntryView {
  const { account, profile, assessment } = loaded;
  const { facts, payCycle } = assessment;
  return {
    rank: decision.rank ?? null,
    accountId: account.accountId,
    status: decision.status,
    priority: decision.priority,
    reasons: decision.factors.slice(0, 3).map((f) => f.label),
    blockedReason: decision.blockedBy?.detail ?? null,
    nextAttempt: decision.nextAttempt ?? null,
    checks: decision.checks.map(({ id, label, passed, detail }) => ({ id, label, passed, detail })),
    customer: {
      fullName: fullName(profile),
      firstName: profile.firstName,
      city: profile.city,
      state: profile.state,
      localTime: `${decision.localClock.time} ${decision.localClock.zone}`,
      phone: profile.phoneMasked,
      email: profile.email,
      dateOfBirth: profile.dateOfBirth,
      zipCode: profile.zipCode,
      yearsWithCreditor: profile.yearsWithCreditor,
      notes: profile.notes,
    },
    account: {
      creditor: CREDITORS[account.creditorId].name,
      product: `${account.product} ending in ${account.creditorAccountLast4}`,
      balance: formatUsd(account.balanceCents),
      chargedOffOn: spokenDate(account.chargeOffDate),
      placedDaysAgo: facts.daysSincePlacement,
      lastPaymentOn: spokenDate(account.lastPaymentDate),
    },
    history: [...profile.contactHistory]
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 5)
      .map((contact) => describeContact(contact, today)),
    signals: {
      brokenPromisesLast30Days: facts.brokenPromisesLast30Days,
      payCycle:
        payCycle.frequency === "biweekly" && payCycle.nextPayday
          ? `Every other ${payCycle.weekday}; next ${spokenDate(payCycle.nextPayday)}`
          : "Unknown",
      income: INCOME[facts.incomePattern],
      hardshipReported: facts.hardshipReported,
      propensity: `${facts.propensity.band} (${facts.propensity.score.toFixed(2)})`,
    },
  };
}

export class CallQueueService {
  constructor(private readonly systems: BackendSystems) {}

  /** Reads the portfolio core, the CRM and the mandate, then ranks every placed account. */
  async buildQueue(now: Date): Promise<QueueView> {
    const today = todayIn(AGENCY.timeZone, now);
    const { core, crm, mandates, assessor } = this.systems;
    const accounts = await core.listAccounts(today);
    const loaded = await Promise.all(
      accounts.map(async (account): Promise<Loaded | undefined> => {
        const profile = await crm.getProfile(account.accountId, today);
        if (!profile) return undefined;
        const mandate = await mandates.getMandate(account.creditorId);
        return { account, profile, assessment: await assessor.assess(account, profile, mandate, today) };
      }),
    );
    const byId = new Map<string, Loaded>();
    for (const item of loaded) if (item) byId.set(item.account.accountId, item);
    const ranked = rankQueue([...byId.values()].map((item) => decideContact(item, now, today)));
    const clock = localClock(now, AGENCY.timeZone);
    return {
      asOf: now.toISOString(),
      asOfLabel: `${spokenDate(today)} · ${clock.time} ${clock.zone}`,
      creditor: CREDITORS.northbank.name,
      entries: ranked.map((decision) => toView(byId.get(decision.accountId)!, decision, today)),
    };
  }
}
