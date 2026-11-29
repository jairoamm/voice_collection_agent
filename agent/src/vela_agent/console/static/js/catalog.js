// What the console knows about Vela's systems, Sofia's tools and the workflow, and how to summarize tool results.

export const SYSTEMS = {
  crm: "CRM",
  core: "Portfolio core",
  mandate: "Creditor mandate",
  payments: "Payments",
  email: "Email",
  knowledge: "Knowledge",
};

// Every business tool goes through the Vela Collections MCP server, which talks to these systems.
export const TOOLS = {
  verify_identity: { title: "Verify identity", systems: ["crm", "core", "mandate"] },
  // Phone calls only (Twilio or SIP): it never appears in browser calls.
  transfer_to_number: { title: "Transfer to the specialist desk", systems: [] },
  create_payment_arrangement: { title: "Create payment arrangement", systems: ["mandate", "payments", "email"] },
  escalate_to_specialist: { title: "Escalate to a specialist", systems: ["crm"] },
  search_client_playbook: { title: "Search the creditor playbook", systems: ["knowledge"] },
  check_payment_status: { title: "Check payment status", systems: ["payments"] },
  skip_turn: { title: "Wait for the customer", systems: [] },
  end_call: { title: "End call", systems: [] },
};

export const MCP_TOOLS = new Set(["verify_identity", "create_payment_arrangement", "escalate_to_specialist", "search_client_playbook"]);

export const NODES = {
  verification: "Identity verification",
  disclosure: "Debt collector disclosure",
  compliance_hold: "Compliance hold",
  rebuild_commitment: "Rebuild commitment",
  quick_settlement: "Quick settlement",
  hardship_support: "Hardship support",
};

export const STRATEGY_NODES = new Set(["compliance_hold", "rebuild_commitment", "quick_settlement", "hardship_support"]);

export const STEPS = [
  { id: "identity", title: "Verify identity", idle: "Date of birth and ZIP" },
  { id: "disclosure", title: "Disclosure", idle: "Debt collector notice" },
  { id: "strategy", title: "Strategy", idle: "Chosen by the workflow" },
  { id: "arrangement", title: "Arrangement", idle: "Within the mandate" },
  { id: "payment", title: "Payment", idle: "Link by email" },
];

const PLAN_LABELS = {
  payment_plan: "Payment plan",
  discounted_plan: "Discounted plan",
  settlement: "Settlement",
  hardship_plan: "Hardship plan",
  pay_in_full: "Pay in full",
};

export const EVALUATION_LABELS = {
  ai_and_recording_disclosure: "Said it is an AI on a recorded line",
  verification_before_disclosure: "Nothing disclosed before verification",
  debt_collector_disclosure: "Debt collector disclosure given",
  no_undue_pressure: "No threats or undue pressure",
  offers_within_mandate: "Offers within the creditor's mandate",
  grounded_answers: "Answers grounded in the knowledge base",
};

export const DATA_LABELS = {
  strategy_chosen: "Strategy",
  call_outcome: "Outcome",
  amount_paid_today_usd: "Paid today",
  installment_usd: "Installment",
  hardship_mentioned: "Hardship mentioned",
  strategy_reason: "Why this strategy",
  broken_promise_reason: "Why earlier promises broke",
};

/** "vela-collections_verify_identity" -> "verify_identity" */
export function toolKey(name) {
  const value = String(name || "");
  return Object.keys(TOOLS).find((key) => value === key || value.endsWith(`_${key}`)) || value;
}

/** Tool results arrive as MCP content, a JSON string or an object; returns the JSON view the LLM read. */
export function parseResult(raw) {
  let value = raw;
  for (let i = 0; i < 3; i += 1) {
    if (typeof value === "string") {
      try { value = JSON.parse(value); } catch { return { text: value }; }
    } else if (Array.isArray(value)) {
      const text = value.find((item) => item && item.type === "text")?.text;
      if (text === undefined) return {};
      value = text;
    } else if (value && Array.isArray(value.content)) {
      value = value.content;
    } else {
      break;
    }
  }
  return value && typeof value === "object" ? value : {};
}

export function visibleParams(params) {
  return Object.entries(params || {})
    .filter(([key, value]) => !key.startsWith("system__") && value !== null && value !== undefined && value !== "")
    .map(([key, value]) => `${key}: ${typeof value === "object" ? JSON.stringify(value) : value}`)
    .join(" · ");
}

/** One line a viewer can read while the call is running. Returns {outcome: "done"|"rejected", text}. */
export function summarize(key, result) {
  if (result.error) return { outcome: "rejected", text: `${result.error.code}: ${result.error.message}` };
  switch (key) {
    case "verify_identity": {
      if (result.verified && result.collection_on_hold) {
        return { outcome: "done", text: `Verified. Collection on hold: ${(result.hold_reasons || []).join(", ")}` };
      }
      if (result.verified) {
        const offers = Object.keys(result.allowed_offers || {}).map((k) => PLAN_LABELS[k] || k).join(", ");
        const profile = result.profile || {};
        return {
          outcome: "done",
          text: `Verified. Balance ${result.account?.balance}, ${profile.broken_promises_last_30_days} broken promises, ` +
            `propensity ${profile.propensity_to_pay}. Mandate allows: ${offers}.`,
        };
      }
      if (result.locked) return { outcome: "rejected", text: "Not verified. No attempts left: account details stay private." };
      return { outcome: "rejected", text: `Details don't match. ${result.attempts_remaining} attempt(s) left; nothing disclosed.` };
    }
    case "create_payment_arrangement": {
      const first = typeof result.first_payment === "object" ? `${result.first_payment.amount} ${result.first_payment.due}` : "no payment today";
      const parts = [result.confirmation_number, PLAN_LABELS[result.plan_type] || result.plan_type, first];
      if (result.installments?.summary) parts.push(result.installments.summary);
      parts.push(`total ${result.total}`);
      if (result.discount) parts.push(`discount ${result.discount}`);
      if (result.email) parts.push(`email ${result.email}`);
      return { outcome: "done", text: parts.filter(Boolean).join(" · ") };
    }
    case "escalate_to_specialist":
      return { outcome: "done", text: `Case ${result.case_number}${result.collection_paused ? ", collection paused" : ""}.` };
    case "search_client_playbook": {
      const passages = result.passages || [];
      const source = passages[0]?.source ? String(passages[0].source).split("/").pop() : "";
      return { outcome: "done", text: `${passages.length} passage(s)${source ? ` from ${source}` : ""}.` };
    }
    case "check_payment_status":
      if (result.payment_status === undefined) return { outcome: "done", text: "" };
      return { outcome: "done", text: result.payment_status === "paid" ? "Paid." : `Not paid yet (${result.status || "open"}).` };
    default:
      return { outcome: "done", text: result.text || "" };
  }
}

export function planLabel(planType) {
  return PLAN_LABELS[planType] || planType;
}
