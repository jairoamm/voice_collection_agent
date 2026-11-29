import type { AccountAssessment } from "./assessment.js";
import { arrangementStatus, type CustomerProfile } from "./crm.js";
import { addDays, daysBetween, spokenDate, type IsoDate } from "./dates.js";
import { formatUsd } from "./money.js";
import type { PlacedAccount } from "./portfolio.js";

/**
 * Vela's contact strategy: who to call next, and who must not be called right now.
 *
 * Rules, not an LLM. The legal checks are deterministic and auditable, and the priority is a transparent score
 * whose reasons a collector can read. In production this is the agency's decisioning engine (or a propensity
 * model) feeding the dialer; in the demo it feeds the collector console. The voice agent never decides whom to call.
 */
export const CONTACT_RULES = {
  /** FDCPA 1692c(a)(1): no calls before 8 AM or after 9 PM at the consumer's location. */
  callingWindow: { startHour: 8, endHour: 21 },
  /** Regulation F 1006.14(b)(2)(i): more than 7 calls in 7 consecutive days is presumed harassment. */
  maxCallsPerWeek: 7,
  /** Regulation F 1006.14(b)(2)(ii): wait 7 days after a telephone conversation about the debt. */
  waitDaysAfterConversation: 7,
} as const;

export type QueueStatus = "ready" | "not_now" | "do_not_call";
export type CheckId = "legal_holds" | "pending_promise" | "recent_conversation" | "call_frequency" | "calling_window";

export interface ContactCheck {
  id: CheckId;
  label: string;
  passed: boolean;
  detail: string;
  /** Failed date-based checks: the first day the check passes again. */
  clearsOn?: IsoDate;
}

export interface PriorityFactor {
  label: string;
  points: number;
}

export interface LocalClock {
  hour: number;
  minute: number;
  /** "10:30 AM" */
  time: string;
  /** "ET", "CT", "PT"... */
  zone: string;
}

export interface ContactDecision {
  accountId: string;
  status: QueueStatus;
  /** 0 to 100. Only ranks accounts that can be called now; blocked accounts keep theirs for reference. */
  priority: number;
  /** Highest first. */
  factors: PriorityFactor[];
  checks: ContactCheck[];
  /** The first failed check, when the account cannot be called now. */
  blockedBy?: ContactCheck;
  /** When the account may be called again ("Saturday, November 14", "Today at 8:00 AM PT"). */
  nextAttempt?: string;
  localClock: LocalClock;
}

export interface ContactInput {
  account: PlacedAccount;
  profile: CustomerProfile;
  assessment: AccountAssessment;
}

const ZONES: Record<string, string> = {
  "America/New_York": "ET",
  "America/Chicago": "CT",
  "America/Denver": "MT",
  "America/Phoenix": "MT",
  "America/Los_Angeles": "PT",
};

const HOLD_DETAILS: Record<string, string> = {
  "open dispute": "Open dispute: no collection calls until the debt is verified",
  "cease-communication request": "Cease-communication request: written contact only",
  "attorney representation": "Represented by an attorney: contact the attorney only",
  "bankruptcy filing": "Bankruptcy filing: collection stopped",
  "active military duty (SCRA)": "Active military duty (SCRA): specialist review first",
  "deceased flag": "Deceased flag: estate process only",
};

/** Call outcomes where the agency spoke with the verified customer about the debt (Reg F's 7-day wait). */
const CONVERSATION_OUTCOMES: ReadonlySet<string> = new Set([
  "promise_to_pay",
  "promise_broken",
  "refused",
  "arrangement",
  "escalated",
  "callback_requested",
  "no_agreement",
]);

export function localClock(now: Date, timeZone: string): LocalClock {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const part = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? "0");
  const time = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(now);
  const zone =
    ZONES[timeZone] ??
    new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "short" }).formatToParts(now).find((p) => p.type === "timeZoneName")?.value ??
    timeZone;
  return { hour: part("hour"), minute: part("minute"), time, zone };
}

function daysAgoText(days: number): string {
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  return `${days} days ago`;
}

function legalHolds(assessment: AccountAssessment): ContactCheck {
  const base = { id: "legal_holds" as const, label: "No legal hold" };
  const first = assessment.holds[0];
  if (first === undefined) return { ...base, passed: true, detail: "None on file" };
  return { ...base, passed: false, detail: HOLD_DETAILS[first] ?? `Legal hold: ${first}` };
}

function pendingPromise(profile: CustomerProfile, today: IsoDate): ContactCheck {
  const base = { id: "pending_promise" as const, label: "No pending promise to pay" };
  if (profile.arrangement) {
    const { next } = arrangementStatus(profile.arrangement, today);
    if (next) {
      const due = next.dueDate === today ? "today" : spokenDate(next.dueDate);
      return {
        ...base,
        passed: false,
        detail: `On plan ${profile.arrangement.confirmationNumber}: next payment ${formatUsd(next.amountCents)} due ${due}`,
        clearsOn: addDays(next.dueDate, 1),
      };
    }
  }
  const pending = profile.contactHistory
    .filter((c) => c.outcome === "promise_to_pay" && c.promisedDate !== undefined && c.promisedDate >= today)
    .sort((a, b) => (a.promisedDate ?? "").localeCompare(b.promisedDate ?? ""))[0];
  if (!pending?.promisedDate) return { ...base, passed: true, detail: "None" };
  const amount = pending.promisedCents === undefined ? "A payment" : formatUsd(pending.promisedCents);
  return { ...base, passed: false, detail: `${amount} promised by ${spokenDate(pending.promisedDate)}`, clearsOn: addDays(pending.promisedDate, 1) };
}

function recentConversation(profile: CustomerProfile, today: IsoDate): ContactCheck {
  const wait = CONTACT_RULES.waitDaysAfterConversation;
  const base = { id: "recent_conversation" as const, label: `${wait}-day wait after a conversation (Reg F)` };
  const last = profile.contactHistory
    .filter((c) => c.channel === "call" && CONVERSATION_OUTCOMES.has(c.outcome))
    .map((c) => c.date)
    .sort()
    .at(-1);
  if (last === undefined) return { ...base, passed: true, detail: "No conversation on record" };
  const ago = daysBetween(last, today);
  if (ago >= wait) return { ...base, passed: true, detail: `Last conversation ${ago} days ago` };
  return { ...base, passed: false, detail: `Spoke with the customer ${daysAgoText(ago)}`, clearsOn: addDays(last, wait) };
}

function callFrequency(profile: CustomerProfile, today: IsoDate): ContactCheck {
  const max = CONTACT_RULES.maxCallsPerWeek;
  const base = { id: "call_frequency" as const, label: `At most ${max} calls in 7 days (Reg F)` };
  const calls = profile.contactHistory
    .filter((c) => c.channel === "call" && daysBetween(c.date, today) >= 0 && daysBetween(c.date, today) < 7)
    .map((c) => c.date)
    .sort();
  const detail = `${calls.length} of ${max} calls in the last 7 days`;
  if (calls.length < max) return { ...base, passed: true, detail };
  // Calling again is allowed once enough of the oldest calls have left the 7-day window.
  return { ...base, passed: false, detail, clearsOn: addDays(calls[calls.length - max]!, 7) };
}

function callingWindow(clock: LocalClock): ContactCheck {
  const { startHour, endHour } = CONTACT_RULES.callingWindow;
  const base = { id: "calling_window" as const, label: "8 AM to 9 PM at the customer's location" };
  const now = `${clock.time} ${clock.zone} there now`;
  if (clock.hour >= startHour && clock.hour < endHour) return { ...base, passed: true, detail: now };
  return { ...base, passed: false, detail: `${now}: outside the calling window` };
}

function priorityFactors(input: ContactInput, today: IsoDate): PriorityFactor[] {
  const { account, profile, assessment } = input;
  const { facts, payCycle } = assessment;
  const factors: PriorityFactor[] = [];

  const broken = profile.contactHistory.filter((c) => c.outcome === "promise_broken" && daysBetween(c.date, today) <= 30);
  if (broken.length > 0) {
    const span = Math.max(...broken.map((c) => daysBetween(c.promisedDate ?? c.date, today)));
    const label = broken.length === 1 ? `Broke a promise to pay ${daysAgoText(span)}` : `Broke ${broken.length} promises to pay in the last ${span} days`;
    factors.push({ label, points: 20 * Math.min(broken.length, 2) });
  }
  if (payCycle.nextPayday !== undefined) {
    const until = daysBetween(today, payCycle.nextPayday);
    if (until >= 0 && until <= 7) factors.push({ label: until === 0 ? "Payday is today" : `Payday expected ${spokenDate(payCycle.nextPayday)}`, points: 15 });
  }
  const placed = facts.daysSincePlacement;
  if (placed <= 7) factors.push({ label: `New placement: received ${daysAgoText(placed)}`, points: 20 });
  else if (placed <= 30) factors.push({ label: `Placed ${placed} days ago: the first 30 days recover best`, points: 10 });
  if (!profile.contactHistory.some((c) => c.channel === "call")) factors.push({ label: "Not reached by phone yet", points: 5 });
  factors.push({ label: `Balance ${formatUsd(account.balanceCents)}`, points: Math.min(15, Math.round(account.balanceCents / 30_000)) });
  const band = facts.propensity.band;
  factors.push({
    label: `${band[0]!.toUpperCase()}${band.slice(1)} propensity to pay (${facts.propensity.score.toFixed(2)})`,
    points: Math.round(facts.propensity.score * 20),
  });
  return factors.filter((f) => f.points > 0).sort((a, b) => b.points - a.points);
}

function nextAttempt(failed: ContactCheck[], clock: LocalClock, today: IsoDate): string | undefined {
  const dates = failed.map((c) => c.clearsOn).filter((d): d is IsoDate => d !== undefined).sort();
  const latest = dates.at(-1);
  if (latest !== undefined) return latest === addDays(today, 1) ? `Tomorrow, ${spokenDate(latest)}` : spokenDate(latest);
  if (failed.some((c) => c.id === "calling_window")) {
    const day = clock.hour < CONTACT_RULES.callingWindow.startHour ? "Today" : "Tomorrow";
    return `${day} at 8:00 AM ${clock.zone}`;
  }
  return undefined;
}

/** Decides whether one account may be called now and how urgent it is. `today` is the agency's calendar date. */
export function decideContact(input: ContactInput, now: Date, today: IsoDate): ContactDecision {
  const clock = localClock(now, input.profile.timeZone);
  const checks = [
    legalHolds(input.assessment),
    pendingPromise(input.profile, today),
    recentConversation(input.profile, today),
    callFrequency(input.profile, today),
    callingWindow(clock),
  ];
  const factors = priorityFactors(input, today);
  const priority = Math.min(100, factors.reduce((sum, f) => sum + f.points, 0));
  const failed = checks.filter((c) => !c.passed);
  const blockedBy = failed[0];
  const decision: ContactDecision = { accountId: input.account.accountId, status: "ready", priority, factors, checks, localClock: clock };
  if (blockedBy === undefined) return decision;
  if (blockedBy.id === "legal_holds") return { ...decision, status: "do_not_call", blockedBy };
  const next = nextAttempt(failed, clock, today);
  return { ...decision, status: "not_now", blockedBy, ...(next ? { nextAttempt: next } : {}) };
}

const STATUS_ORDER: Record<QueueStatus, number> = { ready: 0, not_now: 1, do_not_call: 2 };

/** Callable accounts first, by priority; then the ones to call later; then the ones not to call. */
export function rankQueue(decisions: ContactDecision[]): Array<ContactDecision & { rank?: number }> {
  const sorted = [...decisions].sort(
    (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.priority - a.priority || a.accountId.localeCompare(b.accountId),
  );
  return sorted.map((decision, index) => (decision.status === "ready" ? { ...decision, rank: index + 1 } : decision));
}
