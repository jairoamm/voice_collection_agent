import { addDays, type IsoDate } from "./dates.js";
import type { Cents } from "./money.js";

/**
 * Simulated CRM: who the customer is, how to reach them and what happened in previous contacts.
 * The seed below is the CRM's starting state; calls with Sofia are added on top of it (see call-log.ts).
 */
export type ContactChannel = "sms" | "email" | "call";
export type ContactOutcome =
  | "no_response"
  | "promise_to_pay"
  | "promise_broken"
  | "refused"
  | "wrong_party"
  // Written back after calls with Sofia.
  | "arrangement"
  | "escalated"
  | "callback_requested"
  | "no_agreement"
  | "not_verified";

export interface ContactAttempt {
  date: IsoDate;
  channel: ContactChannel;
  outcome: ContactOutcome;
  promisedCents?: Cents;
  promisedDate?: IsoDate;
  /** Calls with Sofia: the conversation, the arrangement agreed and what was paid during the call. */
  conversationId?: string;
  confirmationNumber?: string;
  planType?: string;
  paidCents?: Cents;
  escalationReason?: string;
}

export interface ArrangementPayment {
  dueDate: IsoDate;
  amountCents: Cents;
  paid: boolean;
}

/** The payment arrangement the customer is on, written back to the CRM after the call that created it. */
export interface ActiveArrangement {
  confirmationNumber: string;
  planType: string;
  createdOn: IsoDate;
  totalCents: Cents;
  discountPct: number;
  /** Every scheduled payment, the first one included, in date order. */
  payments: ArrangementPayment[];
}

export interface PastPayment {
  date: IsoDate;
  amountCents: Cents;
}

export interface ComplianceFlags {
  disputeOpen: boolean;
  ceaseRequested: boolean;
  attorneyRepresented: boolean;
  bankruptcy: boolean;
  activeMilitary: boolean;
  deceased: boolean;
}

export interface CustomerProfile {
  accountId: string;
  firstName: string;
  lastName: string;
  dateOfBirth: IsoDate;
  zipCode: string;
  city: string;
  state: string;
  /** IANA time zone of the customer's address; calling windows are checked in local time. */
  timeZone: string;
  phoneMasked: string;
  /** Email on file. The demo's email adapter redirects every message to the demo inbox. */
  email: string;
  yearsWithCreditor: number;
  hardshipReported: boolean;
  notes: string[];
  contactHistory: ContactAttempt[];
  /** Payments made to the original creditor before charge-off; used to infer the customer's pay cycle. */
  paymentHistory: PastPayment[];
  flags: ComplianceFlags;
  arrangement?: ActiveArrangement;
}

const NO_FLAGS: ComplianceFlags = {
  disputeOpen: false,
  ceaseRequested: false,
  attorneyRepresented: false,
  bankruptcy: false,
  activeMilitary: false,
  deceased: false,
};

/** Fridays N weeks back from the most recent Friday on or before `today - minDaysAgo`. */
function pastFridays(today: IsoDate, count: number, everyDays: number, minDaysAgo: number): IsoDate[] {
  let anchor = addDays(today, -minDaysAgo);
  while (new Date(`${anchor}T12:00:00Z`).getUTCDay() !== 5) anchor = addDays(anchor, -1);
  return Array.from({ length: count }, (_, i) => addDays(anchor, -i * everyDays));
}

function monthlyPayments(today: IsoDate, daysAgo: number[], amountCents: Cents): PastPayment[] {
  return daysAgo.map((d) => ({ date: addDays(today, -d), amountCents }));
}

function seedProfiles(today: IsoDate): CustomerProfile[] {
  const daysAgo = (days: number): IsoDate => addDays(today, -days);
  return [
    {
      accountId: "VR-1001",
      firstName: "Daniel",
      lastName: "Reyes",
      dateOfBirth: "1988-04-12",
      zipCode: "33130",
      city: "Miami",
      state: "FL",
      timeZone: "America/New_York",
      phoneMasked: "(305) ***-0142",
      email: "daniel.reyes@example.com",
      yearsWithCreditor: 4,
      hardshipReported: false,
      notes: ["Says his income varies week to week; drives for a rideshare app."],
      contactHistory: [
        { date: daysAgo(19), channel: "sms", outcome: "no_response" },
        { date: daysAgo(18), channel: "email", outcome: "no_response" },
        { date: daysAgo(16), channel: "call", outcome: "promise_broken", promisedCents: 20_000, promisedDate: daysAgo(12) },
        { date: daysAgo(8), channel: "call", outcome: "promise_broken", promisedCents: 20_000, promisedDate: daysAgo(5) },
      ],
      // Biweekly Friday payments. The 217-day offset puts the next payday 1 to 7 days from today ("this Friday").
      paymentHistory: pastFridays(today, 6, 14, 217).map((date) => ({ date, amountCents: 9_500 })),
      flags: { ...NO_FLAGS },
    },
    {
      accountId: "VR-1002",
      firstName: "Maria",
      lastName: "Torres",
      dateOfBirth: "1984-09-23",
      zipCode: "30309",
      city: "Atlanta",
      state: "GA",
      timeZone: "America/New_York",
      phoneMasked: "(404) ***-0187",
      email: "maria.torres@example.com",
      yearsWithCreditor: 7,
      hardshipReported: false,
      notes: [],
      contactHistory: [{ date: daysAgo(2), channel: "email", outcome: "no_response" }],
      paymentHistory: monthlyPayments(today, [120, 150, 180], 30_000),
      flags: { ...NO_FLAGS },
    },
    {
      accountId: "VR-1003",
      firstName: "Kevin",
      lastName: "Brooks",
      dateOfBirth: "1979-01-30",
      zipCode: "60614",
      city: "Chicago",
      state: "IL",
      timeZone: "America/Chicago",
      phoneMasked: "(312) ***-0390",
      email: "kevin.brooks@example.com",
      yearsWithCreditor: 3,
      hardshipReported: true,
      notes: ["On unpaid medical leave since last spring, per his last call."],
      contactHistory: [{ date: daysAgo(10), channel: "call", outcome: "refused" }],
      paymentHistory: monthlyPayments(today, [160, 190], 15_000),
      flags: { ...NO_FLAGS },
    },
    {
      accountId: "VR-1004",
      firstName: "James",
      lastName: "Whitfield",
      dateOfBirth: "1975-06-08",
      zipCode: "75201",
      city: "Dallas",
      state: "TX",
      timeZone: "America/Chicago",
      phoneMasked: "(214) ***-0118",
      email: "james.whitfield@example.com",
      yearsWithCreditor: 9,
      hardshipReported: false,
      notes: ["Disputed the balance in writing; verification of the debt is pending."],
      contactHistory: [
        { date: daysAgo(30), channel: "call", outcome: "no_response" },
        { date: daysAgo(12), channel: "email", outcome: "no_response" },
      ],
      paymentHistory: monthlyPayments(today, [300, 330, 360], 21_000),
      flags: { ...NO_FLAGS, disputeOpen: true },
    },
    {
      accountId: "VR-1005",
      firstName: "Priya",
      lastName: "Nair",
      dateOfBirth: "1991-02-17",
      zipCode: "95112",
      city: "San Jose",
      state: "CA",
      timeZone: "America/Los_Angeles",
      phoneMasked: "(408) ***-0163",
      email: "priya.nair@example.com",
      yearsWithCreditor: 2,
      hardshipReported: false,
      notes: [],
      // Seven unanswered dialer attempts in seven days: the Regulation F call-frequency limit.
      contactHistory: [
        { date: daysAgo(8), channel: "sms", outcome: "no_response" },
        ...[6, 5, 4, 3, 2, 1, 0].map((d) => ({ date: daysAgo(d), channel: "call" as const, outcome: "no_response" as const })),
      ],
      paymentHistory: monthlyPayments(today, [190, 220, 250], 41_000),
      flags: { ...NO_FLAGS },
    },
    {
      accountId: "VR-1006",
      firstName: "Robert",
      lastName: "Kim",
      dateOfBirth: "1983-11-02",
      zipCode: "98103",
      city: "Seattle",
      state: "WA",
      timeZone: "America/Los_Angeles",
      phoneMasked: "(206) ***-0175",
      email: "robert.kim@example.com",
      yearsWithCreditor: 5,
      hardshipReported: false,
      notes: ["Agreed to pay $300 after his next paycheck."],
      contactHistory: [
        { date: daysAgo(9), channel: "sms", outcome: "no_response" },
        { date: daysAgo(2), channel: "call", outcome: "promise_to_pay", promisedCents: 30_000, promisedDate: addDays(today, 3) },
      ],
      paymentHistory: monthlyPayments(today, [230, 260, 290], 18_000),
      flags: { ...NO_FLAGS },
    },
    {
      accountId: "VR-1007",
      firstName: "Linda",
      lastName: "Okafor",
      dateOfBirth: "1969-08-29",
      zipCode: "90012",
      city: "Los Angeles",
      state: "CA",
      timeZone: "America/Los_Angeles",
      phoneMasked: "(213) ***-0129",
      email: "linda.okafor@example.com",
      yearsWithCreditor: 5,
      hardshipReported: false,
      notes: [],
      contactHistory: [
        { date: daysAgo(30), channel: "sms", outcome: "no_response" },
        { date: daysAgo(12), channel: "call", outcome: "no_response" },
        { date: daysAgo(9), channel: "call", outcome: "no_response" },
      ],
      paymentHistory: monthlyPayments(today, [275, 305, 335], 12_000),
      flags: { ...NO_FLAGS },
    },
    {
      accountId: "VR-1008",
      firstName: "Carlos",
      lastName: "Mendez",
      dateOfBirth: "1986-03-14",
      zipCode: "77002",
      city: "Houston",
      state: "TX",
      timeZone: "America/Chicago",
      phoneMasked: "(713) ***-0154",
      email: "carlos.mendez@example.com",
      yearsWithCreditor: 6,
      hardshipReported: false,
      notes: ["Works offshore on contracts; told Northbank he was between jobs."],
      contactHistory: [
        { date: daysAgo(8), channel: "email", outcome: "no_response" },
        { date: daysAgo(6), channel: "sms", outcome: "no_response" },
      ],
      paymentHistory: monthlyPayments(today, [160, 190, 220, 250, 280], 25_000),
      flags: { ...NO_FLAGS },
    },
  ];
}

export function findCustomerProfile(accountId: string, today: IsoDate): CustomerProfile | undefined {
  const id = accountId.trim().toUpperCase();
  return seedProfiles(today).find((profile) => profile.accountId === id);
}

export function fullName(profile: Pick<CustomerProfile, "firstName" | "lastName">): string {
  return `${profile.firstName} ${profile.lastName}`;
}

/** The next unpaid payment of an arrangement, and whether an earlier one was missed. */
export function arrangementStatus(
  arrangement: ActiveArrangement,
  today: IsoDate,
): { next?: ArrangementPayment; missed?: ArrangementPayment } {
  const unpaid = arrangement.payments.filter((p) => !p.paid);
  const missed = unpaid.find((p) => p.dueDate < today);
  const next = unpaid.find((p) => p.dueDate >= today);
  return { ...(next ? { next } : {}), ...(missed ? { missed } : {}) };
}
