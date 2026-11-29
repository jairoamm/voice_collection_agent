// Collector console: pick a customer from the contact strategy's queue and call them with Sofia.
// The browser plays the customer's phone; the ElevenLabs SDK (ElevenLabsClient global) carries the WebRTC call.
import { MCP_TOOLS, parseResult, toolKey } from "./catalog.js";
import { CallView, renderAnalysis, renderCrmUpdate } from "./call-view.js";
import { $, api, el, replace } from "./dom.js";
import { renderCustomer, renderQueue } from "./queue-view.js";

const RECORDS_EVERY_MS = 3000;
// The post-call webhook arrives after ElevenLabs finishes the analysis, usually within a minute of hanging up.
const RECORDS_AFTER_CALL_MS = 240_000;
const ANALYSIS_EVERY_MS = 4000;
const ANALYSIS_ATTEMPTS = 45;
// Tool events from two sources (MCP and agent tool events) are merged into one card when they arrive this close.
const MERGE_WINDOW_MS = 20_000;
// Each tool response arrives twice: without and then with its result. Wait this long for the one with the result.
const FULL_RESULT_WAIT_MS = 1500;
// Internal workflow plumbing; the workflow markers already show the node changes.
const HIDDEN_TOOLS = new Set(["transfer_to_agent", "transfer_to_number"]);
// Agent and user turns with no words (silence while the customer pays).
const isSilence = (text) => !String(text || "").replace(/[.…\s]/g, "");
// Self-hosted audio worklets, so the CSP needs no blob: or data: scripts.
const WORKLETS = {
  rawAudioProcessor: "/vendor/worklets/rawAudioProcessor.js",
  audioConcatProcessor: "/vendor/worklets/audioConcatProcessor.js",
};

// compact: the customer cards fold into one line per system while a call is on screen.
const state = { entries: [], selectedId: null, agent: null, call: null, compact: false };
const view = new CallView();
window.velaConsole = state; // for debugging from the browser console
// Set localStorage.velaDebug = "1" to log every SDK event in the browser console.
const DEBUG = window.localStorage?.getItem("velaDebug") === "1";
const debug = (name, event) => { if (DEBUG) console.debug(`[vela] ${name}`, JSON.stringify(event)); };

const selected = () => state.entries.find((entry) => entry.accountId === state.selectedId);

function render() {
  const calling = Boolean(state.call?.active);
  renderQueue($("#queue-list"), state.entries, {
    selectedId: state.selectedId,
    locked: calling,
    calling,
    onSelect: (accountId) => {
      if (state.call?.active) return;
      state.selectedId = accountId;
      state.compact = false;
      render();
    },
    onCall: startCall,
  });
  const entry = selected();
  if (entry) {
    renderCustomer($("#customer"), entry, {
      compact: state.compact,
      onToggleDetails: () => {
        state.compact = !state.compact;
        render();
      },
    });
  }
}

async function loadQueue() {
  try {
    const { queue, agent } = await api("/api/queue");
    state.entries = queue.entries;
    state.agent = agent;
    $("#portfolio").textContent = `${queue.creditor} portfolio · ${queue.entries.length} accounts`;
    $("#as-of").textContent = `Queue as of ${queue.asOfLabel}`;
    if (!selected()) state.selectedId = (queue.entries.find((e) => e.status === "ready") || queue.entries[0])?.accountId;
    render();
  } catch (error) {
    $("#as-of").textContent = "Call queue unavailable";
    replace(
      $("#customer"),
      el("p", { class: "call-error" }, `Could not load the call queue: ${error.message}`),
      el("button", { type: "button", class: "secondary", onclick: loadQueue }, "Try again"),
    );
  }
}

/** Maps a tool event to its card, merging the MCP event and the agent tool event of the same call. */
function cardId(call, eventId, key, source) {
  const id = eventId || `${key}-${Date.now()}`;
  if (call.alias.has(id)) return call.alias.get(id);
  if (MCP_TOOLS.has(key)) {
    const now = Date.now();
    const match = [...call.cards.entries()].reverse().find(([, card]) => card.key === key && !card.sources.has(source) && now - card.at < MERGE_WINDOW_MS);
    if (match) {
      match[1].sources.add(source);
      call.alias.set(id, match[0]);
      return match[0];
    }
  }
  call.cards.set(id, { key, sources: new Set([source]), at: Date.now() });
  call.alias.set(id, id);
  return id;
}

function onMcpToolCall(call, event) {
  const key = toolKey(event.tool_name);
  const id = cardId(call, event.tool_call_id, key, "mcp");
  view.toolStarted(id, key, event.parameters);
  if (event.state === "success") view.toolFinished(id, key, parseResult(event.result));
  if (event.state === "failure") view.toolFinished(id, key, null, event.error_message || "The tool failed.");
}

function workflowTarget(rawResult) {
  const steps = parseResult(rawResult)?.steps;
  if (!Array.isArray(steps)) return undefined;
  return [...steps].reverse().find((step) => step && step.target_node_id)?.target_node_id;
}

function onToolRequest(call, event) {
  if (event.tool_type === "workflow" || HIDDEN_TOOLS.has(event.tool_name)) return;
  const key = toolKey(event.tool_name);
  view.toolStarted(cardId(call, event.tool_call_id, key, "agent"), key, {});
}

function onToolResponse(call, event) {
  if (event.tool_type === "workflow") {
    const target = workflowTarget(event.full_tool_result);
    if (target) view.workflowMoved(target);
    return;
  }
  if (HIDDEN_TOOLS.has(event.tool_name)) return;
  const key = toolKey(event.tool_name);
  const id = cardId(call, event.tool_call_id, key, "agent");
  if (event.full_tool_result !== undefined) {
    clearTimeout(call.pending.get(id));
    view.toolFinished(id, key, parseResult(event.full_tool_result));
  } else if (!MCP_TOOLS.has(key)) {
    // MCP tools get their result from the MCP event. For the others, give the copy with the result a moment.
    const failure = event.is_error ? "The tool returned an error." : undefined;
    call.pending.set(id, setTimeout(() => view.toolFinished(id, key, {}, failure), FULL_RESULT_WAIT_MS));
  }
}

/** After the call: the post-call webhook wrote the outcome to the CRM, so the contact strategy re-ranks the queue. */
async function onCrmUpdated(call, crm) {
  await loadQueue();
  const after = state.entries.find((entry) => entry.accountId === call.entry.accountId);
  renderCrmUpdate($("#crm-update"), { crm, before: call.entry, after });
}

function pollRecords(call) {
  const tick = async () => {
    if (!call.conversationId) return;
    try {
      const { records } = await api(`/api/calls/${call.conversationId}/records?accountId=${encodeURIComponent(call.entry.accountId)}`);
      view.applyRecords(records);
      if (records?.crm && !call.crmShown) {
        call.crmShown = true;
        await onCrmUpdated(call, records.crm);
        return;
      }
    } catch {
      // Transient: the next poll retries.
    }
    const stillRelevant = call.active || Date.now() - call.endedAt < RECORDS_AFTER_CALL_MS;
    if (stillRelevant) call.recordsTimer = setTimeout(tick, RECORDS_EVERY_MS);
  };
  tick();
}

function pollAnalysis(call) {
  let attempts = 0;
  const tick = async () => {
    attempts += 1;
    let conversation = null;
    try {
      ({ conversation } = await api(`/api/calls/${call.conversationId}/analysis`));
    } catch {
      // Transient: retry below.
    }
    renderAnalysis($("#analysis"), conversation, state.agent?.dashboardUrl);
    if (conversation?.strategy) view.workflowMoved(conversation.strategy);
    const done = conversation && (conversation.status === "done" || conversation.status === "failed");
    if (!done && attempts < ANALYSIS_ATTEMPTS) setTimeout(tick, ANALYSIS_EVERY_MS);
  };
  tick();
}

function onDisconnect(call, details) {
  if (!call.active) return;
  call.active = false;
  call.endedAt = Date.now();
  view.ended(details?.reason);
  if (details?.reason === "error") view.showError(details.message || "The connection was lost.");
  render();
  if (call.conversationId) {
    pollAnalysis(call);
    renderCrmUpdate($("#crm-update"), { waiting: true, before: call.entry });
  }
}

async function startCall(entry) {
  if (state.call?.active) return;
  const call = {
    entry, active: true, conversationId: null, conversation: null, cards: new Map(), alias: new Map(), pending: new Map(), endedAt: 0,
  };
  state.call = call;
  state.compact = true;
  view.reset();
  $("#analysis").hidden = true;
  $("#crm-update").hidden = true;
  view.setStatus("connecting");
  render();
  try {
    const session = await api("/api/calls", { method: "POST", body: JSON.stringify({ accountId: entry.accountId }) });
    call.conversation = await window.ElevenLabsClient.Conversation.startSession({
      conversationToken: session.conversationToken,
      connectionType: "webrtc",
      workletPaths: WORKLETS,
      dynamicVariables: session.dynamicVariables,
      userId: session.userId,
      onConnect: ({ conversationId }) => {
        call.conversationId = conversationId;
        view.setConversationId(conversationId);
        view.startTimer();
        pollRecords(call);
      },
      onStatusChange: ({ status }) => { if (call.active) view.setStatus(status); },
      onModeChange: ({ mode }) => view.setMode(mode),
      onMessage: ({ message, role, source }) => {
        if (!isSilence(message)) view.addMessage(role || (source === "ai" ? "agent" : "user"), message, entry.customer.firstName);
      },
      onAgentResponseCorrection: (event) => view.correctAgentMessage(event.original_agent_response, event.corrected_agent_response),
      onMCPToolCall: (event) => { debug("mcp_tool_call", event); onMcpToolCall(call, event); },
      onAgentToolRequest: (event) => { debug("agent_tool_request", event); onToolRequest(call, event); },
      onAgentToolResponse: (event) => { debug("agent_tool_response", event); onToolResponse(call, event); },
      onError: (message, context) => { debug("error", { message, context }); view.showError(String(message)); },
      onDisconnect: (details) => { debug("disconnect", details); onDisconnect(call, details); },
    });
  } catch (error) {
    const message = String(error?.message || error);
    view.showError(/permission|notallowed/i.test(message) ? "Allow the microphone so you can answer as the customer." : message);
    call.active = false;
    view.setStatus("disconnected");
    render();
  }
}

$("#hangup").addEventListener("click", () => state.call?.conversation?.endSession());
$("#mute").addEventListener("click", (event) => {
  const conversation = state.call?.conversation;
  if (!conversation) return;
  const muted = event.currentTarget.dataset.muted !== "true";
  conversation.setMicMuted(muted);
  event.currentTarget.dataset.muted = String(muted);
  event.currentTarget.textContent = muted ? "Unmute" : "Mute";
});
window.addEventListener("beforeunload", () => state.call?.conversation?.endSession());

loadQueue();
