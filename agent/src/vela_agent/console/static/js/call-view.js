// The live call card: workflow stepper, systems strip, transcript, tool timeline, and the post-call analysis.
import {
  DATA_LABELS, EVALUATION_LABELS, NODES, STEPS, STRATEGY_NODES, SYSTEMS, TOOLS, planLabel, summarize, visibleParams,
} from "./catalog.js";
import { $, duration, el, flash, humanize, replace } from "./dom.js";

export class CallView {
  constructor() {
    this.dot = $("#call-dot");
    this.mode = $("#call-mode");
    this.timer = $("#call-timer");
    this.copyButton = $("#copy-conversation");
    this.conversationId = $("#conversation-id");
    this.mute = $("#mute");
    this.hangup = $("#hangup");
    this.error = $("#call-error");
    this.transcript = $("#transcript");
    this.timeline = $("#timeline");
    this.stepper = $("#stepper");
    this.strip = $("#systems-strip");
    this.tools = new Map();
    this.steps = new Map();
    this.chips = new Map();
    this.copyButton.addEventListener("click", () => navigator.clipboard?.writeText(this.conversationId.textContent));
    this.renderStrip();
    this.renderSteps();
  }

  renderStrip() {
    this.chips.clear();
    replace(
      this.strip,
      Object.entries(SYSTEMS).map(([id, label]) => {
        const count = el("span", { class: "count" }, "0");
        const chip = el("span", { class: `chip sys-${id}`, title: `${label}: tool calls in this conversation` }, label, count);
        this.chips.set(id, { chip, count, n: 0 });
        return chip;
      }),
    );
  }

  renderSteps() {
    this.steps.clear();
    replace(
      this.stepper,
      STEPS.map((step) => {
        const text = el("span", {}, step.idle);
        const node = el("li", { class: "step" }, el("b", {}, step.title), text);
        this.steps.set(step.id, { node, text });
        return node;
      }),
    );
  }

  setStep(id, state, text) {
    const step = this.steps.get(id);
    if (!step) return;
    step.node.className = `step ${state}`;
    if (text) step.text.textContent = text;
  }

  stepState(id) {
    return this.steps.get(id)?.node.classList;
  }

  reset() {
    this.tools.clear();
    this.startedAt = undefined;
    this.renderStrip();
    this.renderSteps();
    replace(this.timeline);
    replace(this.transcript);
    this.error.hidden = true;
    this.copyButton.hidden = true;
    this.timer.textContent = "00:00";
    this.setStep("identity", "active", "Asking for date of birth and ZIP");
  }

  setStatus(status) {
    this.dot.className = `dot ${status}`;
    const live = status === "connected";
    this.mute.disabled = !live;
    this.hangup.disabled = !(live || status === "connecting");
    if (status === "connecting") this.mode.textContent = "Connecting…";
    if (status === "disconnected") this.mode.textContent = "Call ended";
  }

  setMode(mode) {
    const speaking = mode === "speaking";
    this.dot.classList.toggle("speaking", speaking);
    this.mode.textContent = speaking ? "Sofia is speaking" : "Listening";
  }

  setConversationId(id) {
    this.conversationId.textContent = id;
    this.copyButton.hidden = !id;
  }

  startTimer() {
    this.startedAt = Date.now();
    clearInterval(this.interval);
    this.interval = setInterval(() => { this.timer.textContent = duration((Date.now() - this.startedAt) / 1000); }, 500);
  }

  stopTimer() {
    clearInterval(this.interval);
  }

  showError(message) {
    this.error.textContent = message;
    this.error.hidden = false;
  }

  addMessage(role, text, customerName) {
    const agent = role === "agent";
    this.transcript.append(
      el("div", { class: `bubble ${agent ? "agent" : "user"}` }, el("span", { class: "who" }, agent ? "Sofia" : customerName), el("span", { class: "text" }, text)),
    );
    this.transcript.scrollTop = this.transcript.scrollHeight;
  }

  correctAgentMessage(original, corrected) {
    const bubbles = [...this.transcript.querySelectorAll(".bubble.agent .text")];
    const match = bubbles.reverse().find((node) => node.textContent === original);
    if (match) match.textContent = `${corrected} …`;
  }

  useSystems(systems) {
    for (const id of systems) {
      const chip = this.chips.get(id);
      if (!chip) continue;
      chip.n += 1;
      chip.count.textContent = String(chip.n);
      chip.chip.classList.add("used");
      flash(chip.chip);
      for (const node of document.querySelectorAll(`[data-system="${id}"]`)) flash(node, "flash", 1400);
    }
  }

  /** Creates a tool card, or adds the parameters to one created earlier without them. `id` identifies the card. */
  toolStarted(id, key, params) {
    const paramsText = visibleParams(params);
    const existing = this.tools.get(id);
    if (existing) {
      if (paramsText && !existing.params.textContent) existing.params.textContent = paramsText;
      return;
    }
    const info = TOOLS[key] || { title: humanize(key), systems: [] };
    const state = el("span", { class: "tool-state" }, "Running…");
    const paramsNode = el("div", { class: "tool-params" }, paramsText);
    const result = el("div", { class: "tool-result" });
    const node = el(
      "li",
      { class: "tool running" },
      el("div", { class: "tool-head" }, el("span", { class: "tool-name" }, info.title), state),
      info.systems.length
        ? el("div", { class: "tool-chips" }, info.systems.map((s) => el("span", { class: `chip small sys-${s}` }, SYSTEMS[s])))
        : null,
      paramsNode,
      result,
    );
    this.tools.set(id, { node, state, params: paramsNode, result, key, info, finished: false });
    this.timeline.append(node);
    this.timeline.scrollTop = this.timeline.scrollHeight;
  }

  toolFinished(id, key, parsed, failure) {
    if (!this.tools.has(id)) this.toolStarted(id, key, {});
    const tool = this.tools.get(id);
    if (tool.finished) return;
    tool.finished = true;
    const elapsed = this.startedAt ? ` · ${duration((Date.now() - this.startedAt) / 1000)}` : "";
    if (failure) {
      tool.node.className = "tool failed";
      tool.state.textContent = `Failed${elapsed}`;
      tool.result.textContent = failure;
      return;
    }
    const { outcome, text } = summarize(key, parsed || {});
    tool.node.className = `tool ${outcome}`;
    tool.state.textContent = `${outcome === "rejected" ? "Rejected" : "Done"}${elapsed}`;
    tool.result.textContent = text;
    this.useSystems(tool.info.systems);
    this.applyToSteps(key, parsed || {});
  }

  applyToSteps(key, result) {
    if (key === "verify_identity") {
      if (result.verified) {
        this.setStep("identity", "done", "Verified: date of birth and ZIP match");
        if (!this.stepState("disclosure")?.contains("done")) this.setStep("disclosure", "active", "Reading the notice word for word");
        if (result.collection_on_hold) this.workflowMoved("compliance_hold");
      } else if (result.locked) {
        this.setStep("identity", "active", "Locked: nothing disclosed");
      } else {
        this.setStep("identity", "active", `No match: ${result.attempts_remaining} attempt(s) left`);
      }
    }
    if (key === "create_payment_arrangement" && result.status === "created") {
      this.setStep("arrangement", "done", `${result.confirmation_number} · ${planLabel(result.plan_type)}`);
      if (typeof result.first_payment === "object" && result.first_payment.due === "today") {
        this.setStep("payment", "active", `${result.first_payment.amount} link emailed`);
      } else if (typeof result.first_payment === "object") {
        this.setStep("payment", "done", `${result.first_payment.amount} due ${result.first_payment.due}`);
      } else {
        this.setStep("payment", "skipped", "No payment today");
      }
    }
    if (key === "check_payment_status" && result.payment_status === "paid") {
      this.setStep("payment", "done", "Paid, confirmed by Sofia");
    }
  }

  /** A workflow edge fired: `target` is the node the call moved to. */
  workflowMoved(target) {
    if (this.lastNode === target) return;
    this.lastNode = target;
    if (target === "disclosure") {
      this.setStep("identity", "done");
      this.setStep("disclosure", "active", "Reading the notice word for word");
    }
    if (STRATEGY_NODES.has(target)) {
      this.setStep("identity", "done");
      this.setStep("disclosure", "done", "Notice read word for word");
      this.setStep("strategy", "done", NODES[target]);
      if (target === "compliance_hold") {
        this.setStep("arrangement", "skipped", "Collection on hold");
        this.setStep("payment", "skipped", "Collection on hold");
      } else if (!this.stepState("arrangement")?.contains("done")) {
        this.setStep("arrangement", "active", "Negotiating");
      }
    }
    this.timeline.append(
      el(
        "li",
        { class: "tool workflow" },
        el("div", { class: "tool-head" }, el("span", { class: "tool-name" }, `Workflow → ${NODES[target] || humanize(target)}`), el("span", { class: "tool-state" }, "ElevenLabs workflow")),
      ),
    );
    this.timeline.scrollTop = this.timeline.scrollHeight;
  }

  /** Call state stored by the MCP tools, polled from DynamoDB through the console server. */
  applyRecords(records) {
    if (!records) return;
    if (records.arrangement && !this.stepState("arrangement")?.contains("done")) {
      this.setStep("arrangement", "done", `${records.arrangement.confirmationNumber} · ${planLabel(records.arrangement.planType)}`);
    }
    if (records.payment?.status === "paid") this.setStep("payment", "done", `Paid ${records.payment.amount}`);
    else if (records.payment?.status === "pending" && !this.stepState("payment")?.contains("done")) {
      this.setStep("payment", "active", `${records.payment.amount} link emailed · waiting`);
    }
  }

  ended(reason) {
    this.stopTimer();
    this.setStatus("disconnected");
    this.mode.textContent = reason === "agent" ? "Sofia ended the call" : reason === "error" ? "Call dropped" : "Call ended";
  }
}

function fact(label, value) {
  return el("div", { class: "fact" }, el("b", {}, label), value);
}

function formatValue(key, value) {
  if (value === null || value === undefined || value === "") return "—";
  if (key.endsWith("_usd")) return `$${Number(value).toFixed(2)}`;
  if (key === "strategy_chosen") return NODES[value] || humanize(value);
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return humanize(value);
}

export function renderAnalysis(container, conversation, dashboardUrl) {
  container.hidden = false;
  if (!conversation || conversation.status !== "done" || !conversation.analysis) {
    const status = conversation?.status ? ` (${humanize(conversation.status)})` : "";
    replace(container, el("h2", {}, "Post-call analysis"), el("p", { class: "muted" }, `ElevenLabs is analyzing the call${status}…`));
    return;
  }
  const { analysis } = conversation;
  const data = analysis.dataCollection || {};
  const quick = ["strategy_chosen", "call_outcome", "amount_paid_today_usd", "installment_usd", "hardship_mentioned"];
  const evaluation = analysis.evaluation || [];
  const passed = evaluation.filter((e) => e.result === "success").length;
  const notApplicable = evaluation.filter((e) => e.result === "unknown").length;
  const evaluationTitle = `Evaluation criteria · ${passed} of ${evaluation.length - notApplicable} passed` +
    (notApplicable ? ` · ${notApplicable} not applicable` : "");
  replace(
    container,
    el("h2", {}, "Post-call analysis by ElevenLabs"),
    el(
      "div",
      { class: "facts" },
      ["success", "failure"].includes(analysis.callSuccessful) ? fact("Call", humanize(analysis.callSuccessful)) : null,
      fact("Duration", duration(conversation.durationSecs || 0)),
      fact("Workflow", (conversation.workflowPath || []).map((n) => NODES[n] || n).join(" → ") || "—"),
      quick.filter((key) => key in data).map((key) => fact(DATA_LABELS[key] || humanize(key), formatValue(key, data[key]))),
    ),
    el(
      "div",
      { class: "analysis-grid" },
      el(
        "div",
        {},
        el("h3", {}, analysis.title || "Summary"),
        el("p", {}, analysis.summary || ""),
        data.strategy_reason ? el("p", { class: "muted" }, `Why this strategy: ${data.strategy_reason}`) : null,
        el("p", { class: "muted" }, "Conversation ", el("code", {}, conversation.conversationId), " · ", el("a", { href: dashboardUrl, target: "_blank", rel: "noreferrer" }, "Open the agent in ElevenLabs")),
      ),
      el(
        "div",
        {},
        el("h3", {}, evaluationTitle),
        el(
          "ul",
          { class: "evals" },
          evaluation.map((item) =>
            el(
              "li",
              { title: item.rationale || "" },
              el("span", { class: item.result }, item.result === "success" ? "✓" : item.result === "failure" ? "✕" : "–"),
              el(
                "span",
                {},
                EVALUATION_LABELS[item.id] || humanize(item.id),
                item.result === "unknown" ? el("span", { class: "muted" }, " (did not come up)") : null,
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

const OUTCOME_TEXT = {
  arrangement: "Arrangement",
  escalated: "Escalated to a specialist",
  callback_requested: "Callback requested",
  no_agreement: "No agreement",
  not_verified: "Identity not verified",
  wrong_party: "Wrong party",
  refused: "Refused",
};

/** The post-call webhook's effect: the call is in the CRM, and the contact strategy re-ranked the customer. */
export function renderCrmUpdate(container, { waiting, crm, before, after }) {
  container.hidden = false;
  const name = before.customer.firstName;
  if (waiting) {
    replace(
      container,
      el("h2", {}, "CRM write-back"),
      el("p", { class: "waiting" }, `Waiting for ElevenLabs' post-call webhook to write ${name}'s call to the CRM…`),
    );
    return;
  }
  const moved = after && after.status !== before.status;
  const where = after?.status === "ready" ? `still ready to call (#${after.rank})` : after?.status === "do_not_call" ? "moved to Do not call" : "moved to Call later";
  replace(
    container,
    el("h2", {}, "Written back to the CRM"),
    el(
      "ul",
      {},
      el("li", {}, el("strong", {}, "Call logged: "), after?.history?.[0] || OUTCOME_TEXT[crm.outcome] || humanize(crm.outcome)),
      after
        ? el(
            "li",
            {},
            el("strong", {}, "Contact strategy: "),
            `${name} ${moved ? where : where.replace("moved to", "stays in")}`,
            after.blockedReason ? ` · ${after.blockedReason}` : "",
            after.nextAttempt ? ` · next attempt ${after.nextAttempt}` : "",
          )
        : null,
    ),
    el(
      "p",
      { class: "muted" },
      "ElevenLabs posted the call analysis to Vela's backend (HMAC-signed webhook). The CRM now has the outcome, so the next ranking and the next call see it.",
    ),
  );
}
