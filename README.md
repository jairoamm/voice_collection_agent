# Sofia: an AI collections agent on ElevenLabs Agents

Sofia calls customers of **Vela Recovery**, a fictional third-party collections agency that recovers charged-off
accounts for **Northbank**. She verifies identity before saying anything about the debt, gives the legally required
disclosure word for word, chooses a collection strategy from the customer's history, negotiates inside the
creditor's limits, emails the written agreement with a secure payment link, and confirms the payment before she
hangs up.

A collector starts each call from Vela's **collector console**: a queue ranked by the contact strategy, with the
legal checks for every customer, the customer's data from each system, and the live call with every tool Sofia uses.

## High-level flow

Vela keeps the customer in the CRM, the debt in the portfolio core and the creditor's rules in the mandate. Sofia
reaches all of them in one conversation, through one MCP server.

![High-level flow](docs/architecture-overview.png)

## Technical view

![Architecture](docs/architecture.png)

## How the strategy works

| Who decides | What |
|---|---|
| Contact strategy (AWS) | Whom to call and when. It ranks the placed accounts with readable reasons (broken promises, payday, days since placement, balance, propensity) and applies the legal checks: calling hours in the customer's time zone, Regulation F call frequency and the 7-day wait after a conversation, pending promises, legal holds. |
| Backend (AWS) | The facts about the customer (contact history, broken promises, income, pay cycle, hardship) and every offer the creditor's mandate allows, with exact limits. Legal holds (dispute, attorney, bankruptcy) stop collection: they are rules. |
| Agent (ElevenLabs workflow) | Which collection strategy to follow. LLM conditions route the call to a specialist subagent: *rebuild commitment* (broken promises), *quick settlement* (early contact), or *hardship support*, which a strategy node can also hand off to mid-call. Each node carries its own playbook and offer order. |
| Backend again | Every arrangement is validated against the mandate. Anything outside the limits is rejected with the closest valid option, so the LLM cannot invent a discount. |

**Who triggers the call.** The contact strategy is deployed (a Lambda with no HTTP route, invoked with IAM). In the
demo, a collector picks the customer in the console and the browser is the customer's phone. In production, the
selected accounts go to an ElevenLabs outbound campaign that dials through Twilio or SIP inside calling windows, with
retries and callbacks, and each call's data collection updates the next ranking.

Golden path: Daniel has broken two payment promises. Sofia acknowledges them without blame, asks when he gets paid,
accepts $40 today and $50 every other Friday, and, when he asks for a lower total, offers 20% off if every payment
is on time. The agreement arrives by email; he pays while still on the call; Sofia confirms it.

## Collector console

`uv run vela-demo` serves the console and the simulated checkout on `http://127.0.0.1:4173` (loopback only).

- **Call queue** (right panel): the contact strategy's ranking. Callable accounts first, with the top reasons; then
  the ones to call later (Reg F limit, pending promise, outside calling hours) with the next attempt; then the ones
  not to call (open dispute).
- **Customer view**: what the portfolio core, the CRM and the contact strategy know, each labeled with its system.
- **Live call**: the transcript, a stepper (verify, disclose, strategy, arrangement, payment), and one card per tool
  call with its parameters, its result and the systems it touched. Workflow transitions show which strategy the
  agent chose as it happens. The payment step turns green when the customer pays.
- **After the call**: ElevenLabs' post-call analysis (evaluation criteria and data collection), the Conversation ID,
  and the *Written back to the CRM* card once the post-call webhook arrives, with the queue re-ranked.

The console server mints one WebRTC conversation token per call with the API key, so the key never reaches the
browser. It refuses to start a call the legal checks block, accepts only requests addressed to `127.0.0.1` or
`localhost` from its own page, and serves the page with a strict Content Security Policy (scripts from itself only;
connections to ElevenLabs only). For rehearsals outside calling hours, `uv run vela-demo --queue-time 10:30` builds
the queue as of 10:30 AM Eastern today; calls, tools and payments still use the real clock.

## After the call: the outcome goes back to the CRM

When ElevenLabs finishes the post-call analysis, it posts it to Vela's backend (`POST /webhooks/elevenlabs`, signed
with HMAC, from ElevenLabs' egress IPs only). The backend joins it with its own call state and writes one record to
the CRM's call log:

- the contact: verified or not, the outcome, the plan agreed and what was paid, the strategy the agent chose and the
  analysis summary;
- legal flags: a dispute, a cease request or an attorney raised on the call stops the dialer;
- the active plan: the next call sees it in `verify_identity`, and the backend refuses a second plan.

The contact strategy reads the same CRM. After the golden path, Daniel moves from #1 to *Call later* ("On plan PA-…:
next payment $50.00 due Friday, November 20"), and the Reg F 7-day wait after a conversation applies. This is Sofia's
memory between calls. It lives in the CRM, behind identity verification, where the collectors, the dialer and the
auditors also read it. Webhook retries deliver a call more than once; it is recorded once. The webhook carries the
analysis and metadata only (`exclude_transcript`). `uv run vela-demo --reset` clears the recorded calls, so each
rehearsal starts from the same queue.

**ElevenLabs user memory**, tested on a temporary agent. The API exposes `platform_settings.privacy.user_memory`
(scale `minimal`, `balanced` or `maximum`; identity policy `unverified`, `workspace_asserted`, `provider_asserted` or
`challenge_verified`), a `memory_entry_search` system tool, and an `identity_challenge` system tool whose custom
method is completed by one of your tools and a success expression. With `challenge_verified`, memories would unlock
only after the customer passes the challenge, which is what collections needs. User memory requires the Pro plan or
higher; on this workspace's free plan, enabling it returns `403 user_memory_not_available_for_tier`, so it is not used.

## ElevenLabs features used

- **Workflow**: verification subagent → literal say node (debt collector disclosure) → strategy subagents, with
  expression conditions (identity verified, legal hold) and LLM conditions (strategy choice, hardship mid-call).
- **MCP server** (`vela-collections`, our own, on AWS): call context sent in `_meta` from dynamic variables, so the
  LLM never chooses the account; per-tool overrides (pre-tool speech, interruption mode, typing sound); tool
  assignments that write `identity_verified`, `collection_on_hold` and a sanitized payment session id.
- **Webhook tool** `check_payment_status` (Stripe-shaped API), with a workspace secret, a dynamic-variable path
  parameter and a response filter.
- **System tools**: `skip_turn` while the customer pays, `end_call`.
- **Post-call webhook** (workspace webhook with HMAC and retries, attached to Sofia with a per-agent override): writes
  each call's outcome to the CRM. See *After the call*.
- **Human handoff** (`transfer_to_number`, per-provider transfer rules): only when the customer explicitly asks for
  a person. On Twilio it is a warm conference transfer, so the specialist hears Sofia's briefing first; on a SIP trunk
  it is a SIP REFER to the contact center with the account ID in the UUI and an `X-Account-ID` header for the screen
  pop. ElevenLabs offers transfers only on phone calls, so browser calls (the console, the talk-to page) fall back to
  a specialist callback. The destinations are fictional.
- **Knowledge base with RAG**: the customer FAQ, attached only after verification. It is synced from S3.
- **Guardrails**: prompt injection, focus, and a custom blocking guardrail against threats and pressure.
- **Post-call analysis**: six compliance evaluation criteria and data collection (strategy chosen and why, outcome,
  amounts, hardship).
- **Agent tests**: six simulation tests against the real backend; two cheap single-reply checks, one of them built
  from a live practice call where a guardrail misfired; and two tool-call tests for the human handoff, run as Twilio
  calls: one checks the transfer number and the specialist briefing when Daniel asks for a person, the other checks
  that no transfer happens when he is stressed but does not ask. All are attached to the agent.
- **JavaScript SDK** in the console: WebRTC sessions from a server-issued conversation token, and client events for
  tool calls, tool results and workflow transitions (`mcp_tool_call`, `agent_tool_response_full_payload`).
- **Agent as code**: the Python SDK deploys everything idempotently; the workflow graph is validated with the SDK's
  `Workflow` builder.

## Repository

```
agent/      Python. ElevenLabs side: agent config, prompts, workflow, tests, deploy, collector console, checkout.
src/        TypeScript. AWS Lambda: MCP server, contact strategy, mandate rules, arrangements, email, knowledge sync.
infra/      AWS CDK (TypeScript): API Gateway, Lambda, DynamoDB, S3, EventBridge, Bedrock KB, SES permission.
knowledge/  Source documents: customer-faq/ (ElevenLabs KB) and internal-playbooks/ (Bedrock KB).
scripts/    TypeScript utilities: secrets, knowledge upload, API walkthrough.
docs/       Diagrams (draw.io and PNG: business and technical views) and the Loom script.
```

## Run it

Prerequisites: Node 22+, Python 3.13 with `uv`, AWS credentials in the shell, and a `.env` at the repository root
(copy `.env.example`) with `ELEVENLABS_API_KEY` and `DEMO_EMAIL` (the demo inbox; the stack creates its SES
identity, so click the verification link SES emails to it after the first deploy). The API key needs the Agents
permissions and *Webhooks: write* (the deploy creates the post-call webhook).

```bash
npm ci && npm run check                    # TypeScript: typecheck + 116 unit tests
npm run infra:deploy                       # AWS backend (CDK)
npm run knowledge:upload                   # S3 -> ElevenLabs KB and Bedrock KB
cd agent && uv sync && uv run pytest       # Python: 78 unit tests
uv run vela-deploy                         # ElevenLabs: MCP server, tools, webhook, tests, agent (idempotent)
uv run vela-demo --reset                   # collector console + checkout on 127.0.0.1:4173, clean CRM call log
uv run vela-simulate quick                 # single-turn checks (cheap); or handoff, a test key, or all
npm run api:try                            # walk the backend tools without ElevenLabs
```

`vela-deploy` also prints the dashboard link and a talk-to link with Daniel's call variables.

Demo customers (all fictional). The contact strategy decides who can be called; any of them can be verified with
the date of birth and ZIP code below.

| Account | Customer | DOB · ZIP | In the queue |
|---|---|---|---|
| VR-1001 | Daniel Reyes, Miami FL | 1988-04-12 · 33130 | #1: two broken promises, payday next Friday |
| VR-1002 | Maria Torres, Atlanta GA | 1984-09-23 · 30309 | New placement, never called |
| VR-1008 | Carlos Mendez, Houston TX | 1986-03-14 · 77002 | Early placement, paid regularly before |
| VR-1003 | Kevin Brooks, Chicago IL | 1979-01-30 · 60614 | Hardship on file |
| VR-1007 | Linda Okafor, Los Angeles CA | 1969-08-29 · 90012 | Callable from 8 AM Pacific |
| VR-1005 | Priya Nair, San Jose CA | 1991-02-17 · 95112 | Call later: 7 calls in 7 days (Reg F) |
| VR-1006 | Robert Kim, Seattle WA | 1983-11-02 · 98103 | Call later: promise to pay pending |
| VR-1004 | James Whitfield, Dallas TX | 1975-06-08 · 75201 | Do not call: open dispute |

## Security notes and known limitations

- The API Gateway accepts only ElevenLabs' published egress IPs, TLS 1.2+, and a bearer token stored in Secrets
  Manager and as an ElevenLabs workspace secret. In production that token would be replaced by OAuth2 client
  credentials (ElevenLabs auth connections) against the customer's identity provider.
- The post-call webhook route is behind the same IP allowlist. The backend verifies the `ElevenLabs-Signature`
  HMAC with the secret ElevenLabs generated at creation (stored in Secrets Manager), rejects timestamps older than 30
  minutes, and fails closed (503) until the secret exists.
- The contact strategy has no HTTP route: the console invokes it with the operator's IAM credentials.
- The console and the checkout run only on `127.0.0.1`. In production the console would sit behind the company's
  single sign-on.
- SES runs in sandbox mode: every email goes to the verified demo inbox.
- The human handoff needs a phone number on Twilio or a SIP trunk; until then it is configured and tested but never
  fires.
- Payments are simulated with a Stripe-compatible API. The Stripe adapter is in `src/adapters/payments.ts` and
  activates with a `sk_test_` key.
- Clean up: `cd infra && npx cdk destroy`, then delete the agent, MCP server, tools, tests and workspace secret in
  ElevenLabs.
