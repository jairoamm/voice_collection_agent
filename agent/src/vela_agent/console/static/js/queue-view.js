// The call queue (right panel) and the selected customer's data from the core, the CRM and the contact strategy.
import { el, replace } from "./dom.js";

const STATUS_TEXT = { ready: "Ready to call", not_now: "Call later", do_not_call: "Do not call" };
const SECTIONS = [
  ["ready", "Ready to call"],
  ["not_now", "Call later"],
  ["do_not_call", "Do not call"],
];

function priorityBar(priority) {
  const fill = el("span");
  fill.style.width = `${Math.max(4, Math.min(100, priority))}%`;
  return el("span", { class: "bar", title: `Priority ${priority}` }, fill);
}

function row(entry, { selected, locked, onSelect }) {
  const blocked = entry.status !== "ready";
  const reason = blocked ? entry.blockedReason : entry.reasons[0];
  return el(
    "button",
    {
      type: "button",
      class: `q-row${selected ? " selected" : ""}${blocked ? " dimmed" : ""}`,
      disabled: locked && !selected,
      dataset: { account: entry.accountId },
      onclick: () => onSelect(entry.accountId),
    },
    el("span", { class: `rank${entry.rank ? "" : " none"}` }, entry.rank ?? "–"),
    el(
      "span",
      {},
      el("span", { class: "q-name" }, entry.customer.fullName),
      el("span", { class: `q-reason${entry.status === "do_not_call" ? " bad" : blocked ? " warn" : ""}` }, reason),
    ),
    el("span", { class: "q-side" }, el("span", { class: "q-balance" }, entry.account.balance), priorityBar(entry.priority)),
  );
}

function action(entry, { calling, onCall }) {
  if (entry.status !== "ready") {
    return el(
      "div",
      { class: "q-action" },
      el("button", { type: "button", class: "primary", disabled: true }, "Call with Sofia"),
      el("p", { class: "muted" }, entry.nextAttempt ? `Next attempt: ${entry.nextAttempt}.` : "The legal checks block this call."),
    );
  }
  return el(
    "div",
    { class: "q-action" },
    el("button", { type: "button", class: "primary", disabled: calling, onclick: () => onCall(entry) }, calling ? "On the call…" : "📞  Call with Sofia"),
    el("p", { class: "muted" }, `Calls ${entry.customer.firstName} at ${entry.customer.phone} · ${entry.customer.localTime} there now`),
  );
}

export function renderQueue(container, entries, options) {
  const children = [];
  for (const [status, title] of SECTIONS) {
    const group = entries.filter((entry) => entry.status === status);
    if (group.length === 0) continue;
    children.push(el("div", { class: "queue-section" }, `${title} (${group.length})`));
    for (const entry of group) {
      const selected = entry.accountId === options.selectedId;
      children.push(row(entry, { ...options, selected }));
      if (selected) children.push(action(entry, options));
    }
  }
  replace(container, children);
}

function definitions(pairs) {
  return el("dl", {}, pairs.flatMap(([term, value]) => [el("dt", {}, term), el("dd", {}, value)]));
}

export function renderCustomer(container, entry, options = {}) {
  const { customer, account, signals } = entry;
  const core = el(
    "div",
    { class: "sys-card core", dataset: { system: "core" } },
    el("span", { class: "sys-tag sys-core" }, "Portfolio core"),
    el("div", { class: "big" }, account.balance),
    definitions([
      ["Product", account.product],
      ["Creditor", account.creditor],
      ["Charged off", account.chargedOffOn],
      ["With Vela", `${account.placedDaysAgo} days`],
      ["Last payment", account.lastPaymentOn],
    ]),
  );
  const crm = el(
    "div",
    { class: "sys-card crm", dataset: { system: "crm" } },
    el("span", { class: "sys-tag sys-crm" }, "CRM"),
    definitions([
      ["Phone", customer.phone],
      ["Email", customer.email],
      ["Date of birth", customer.dateOfBirth],
      ["ZIP", customer.zipCode],
      ["Pay cycle", signals.payCycle],
      ["Income", signals.income],
    ]),
    el("ul", { class: "list" }, entry.history.map((line) => el("li", {}, line))),
    customer.notes.length ? el("p", { class: "note" }, customer.notes.join(" ")) : null,
  );
  const strategy = el(
    "div",
    { class: "sys-card strategy", dataset: { system: "strategy" } },
    el("span", { class: "sys-tag sys-strategy" }, "Contact strategy"),
    el("div", {}, el("strong", {}, `Priority ${entry.priority}`), entry.rank ? ` · #${entry.rank} in the queue` : ""),
    el("ol", { class: "list" }, entry.reasons.map((reason) => el("li", {}, reason))),
    el(
      "ul",
      { class: "checks" },
      entry.checks.map((check) =>
        el(
          "li",
          {},
          el("span", { class: check.passed ? "ok" : "bad" }, check.passed ? "✓" : "✕"),
          el("span", {}, check.label, el("small", {}, check.detail)),
        ),
      ),
    ),
  );
  // One line per system, shown instead of the cards while a call is on screen.
  const facts = el(
    "div",
    { class: "customer-facts" },
    el("span", { class: "fact-group", dataset: { system: "core" } }, el("span", { class: "sys-tag sys-core" }, "Core"), `${account.balance} · ${account.product}`),
    el(
      "span",
      { class: "fact-group", dataset: { system: "crm" } },
      el("span", { class: "sys-tag sys-crm" }, "CRM"),
      `${signals.brokenPromisesLast30Days} broken promises in 30 days · pay cycle: ${signals.payCycle}`,
    ),
    el(
      "span",
      { class: "fact-group", dataset: { system: "strategy" } },
      el("span", { class: "sys-tag sys-strategy" }, "Strategy"),
      `Priority ${entry.priority}${entry.rank ? ` · #${entry.rank}` : ""}`,
    ),
  );
  replace(
    container,
    el(
      "div",
      { class: "customer-head" },
      el(
        "div",
        {},
        el("div", { class: "eyebrow" }, "Customer"),
        el("h1", {}, customer.fullName, el("span", { class: "muted" }, entry.accountId)),
        el("div", { class: "muted" }, `${customer.city}, ${customer.state} · ${customer.localTime} there now · ${customer.yearsWithCreditor} years with ${account.creditor}`),
      ),
      el(
        "div",
        { class: "customer-actions" },
        el("span", { class: `pill ${entry.status}` }, STATUS_TEXT[entry.status] ?? entry.status),
        options.onToggleDetails
          ? el("button", { type: "button", class: "link-button toggle", onclick: options.onToggleDetails }, options.compact ? "Show details" : "Hide details")
          : null,
      ),
    ),
    el("div", { class: "systems-grid" }, core, crm, strategy),
    facts,
  );
  container.classList.toggle("compact", Boolean(options.compact));
}
