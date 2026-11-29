import { assessAccount, type AccountAssessment } from "../domain/assessment.js";
import { applyCallRecords } from "../domain/call-log.js";
import { findCustomerProfile, type CustomerProfile } from "../domain/crm.js";
import type { IsoDate } from "../domain/dates.js";
import { mandateFor, type Mandate } from "../domain/mandate.js";
import { findPlacedAccount, listPlacedAccounts, type CreditorId, type PlacedAccount } from "../domain/portfolio.js";
import type { CallLog } from "../store/store.js";

/**
 * Ports to the systems behind the agent. In production each one is a client to the real system
 * (core de cartera, CRM, creditor contract terms, decisioning service). In the demo they are backed by
 * simulated data behind the same interfaces, so swapping an adapter does not touch the tools or the agent.
 */
export interface CoreClient {
  getAccount(accountId: string, today: IsoDate): Promise<PlacedAccount | undefined>;
  /** Accounts currently placed with the agency, for the contact strategy. */
  listAccounts(today: IsoDate): Promise<PlacedAccount[]>;
}

export interface CrmClient {
  getProfile(accountId: string, today: IsoDate): Promise<CustomerProfile | undefined>;
}

export interface MandateClient {
  getMandate(creditorId: CreditorId): Promise<Mandate>;
}

/** Facts and limits for an account. It does not choose the collection strategy: the agent does. */
export interface AccountAssessor {
  assess(
    account: PlacedAccount,
    profile: CustomerProfile,
    mandate: Mandate,
    today: IsoDate,
    options?: { hardshipDeclared?: boolean },
  ): Promise<AccountAssessment>;
}

export interface BackendSystems {
  core: CoreClient;
  crm: CrmClient;
  mandates: MandateClient;
  assessor: AccountAssessor;
}

/**
 * The simulated systems. With a call log, the CRM also returns what earlier calls with Sofia recorded (contacts,
 * compliance flags, hardship, the active arrangement); without one, only the seed data.
 */
export function simulatedSystems(callLog?: Pick<CallLog, "listCallRecords">): BackendSystems {
  return {
    core: {
      getAccount: async (accountId, today) => findPlacedAccount(accountId, today),
      listAccounts: async (today) => listPlacedAccounts(today),
    },
    crm: {
      getProfile: async (accountId, today) => {
        const profile = findCustomerProfile(accountId, today);
        if (!profile || !callLog) return profile;
        return applyCallRecords(profile, await callLog.listCallRecords(profile.accountId));
      },
    },
    mandates: { getMandate: async (creditorId) => mandateFor(creditorId) },
    assessor: { assess: async (account, profile, mandate, today, options) => assessAccount(account, profile, mandate, today, options) },
  };
}
