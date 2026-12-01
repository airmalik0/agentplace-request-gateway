# Palmline request gateway

Integration code that takes an AI agent built in [Agentplace](https://agentplace.io) into a customer's systems.

**Palmline Home Services** is a fictional home-services company in Dubai. Its Agentplace agent lets a customer pick
one of 5 services and submit a request with contact details and a preferred time. The agent calls this gateway
through an Agentplace custom API tool; the gateway validates the request, makes sure it is never created twice,
stores it and delivers it to the customer's CRM. The CRM here is a sandbox we also deploy (the "external test
service"), with its own API shape, no deduplication and switchable failure modes.

| | URL |
|---|---|
| Published agent (Agentplace, GPT-6 Luna) | https://8jx8kgndjjtt.run.agentplace.io/ |
| Gateway API | https://palmline-gateway.airmalik.workers.dev (health: [`/health`](https://palmline-gateway.airmalik.workers.dev/health)) |
| CRM sandbox board (public, read-only) | https://palmline-crm.airmalik.workers.dev |
| Live test report | [docs/test-report.md](docs/test-report.md) |
| Ops runbook | [docs/runbook.md](docs/runbook.md) |

## The agent

| | |
|---|---|
| Published agent | **https://8jx8kgndjjtt.run.agentplace.io/** (public, no sign-in) |
| Model | GPT-6 Luna, for the agent and for the Builder |
| Instructions | [`agent/instructions-v3.md`](agent/instructions-v3.md) (current); [v1](agent/instructions-v1.md) and [v2](agent/instructions-v2.md) for the history |
| What I asked the Builder | [`agent/builder-brief-v1.md`](agent/builder-brief-v1.md), [v2](agent/builder-brief-v2.md), [v3](agent/builder-brief-v3.md) |

| Service cards | Summary before submitting | After submitting |
|---|---|---|
| ![Five service cards](docs/agent-services.png) | ![Summary with an explicit confirmation step](docs/agent-summary.png) | ![Request received card with the reference](docs/agent-result.jpg) |

**Flow.**

1. The customer sees the five services as cards (price from, duration) and taps one or just describes the problem.
2. The agent collects name, phone, preferred date and time (email, area and notes optional) from the chat and the
   request form, asking only for what is missing. A time outside 08:00-19:00 or less than 2 hours ahead is moved to
   the nearest valid slot, with the reason in one clause.
3. It shows a summary and submits only after an explicit "yes".
4. The `submit_service_request` tool calls `POST /v1/service-requests` on this gateway with
   `X-Response-Mode: tool` and the conversation id, and the agent shows a "Request received" card with the `PL-`
   reference. Nothing is called "Confirmed": the team calls back to confirm the time.
5. `get_request_status` looks a request up by its reference; `get_services` reads the live catalog (a paused service
   shows up there and in the submit answer).

**Where the integration lives.** Agentplace has no generic HTTP action or MCP-by-URL connection, so the three tools
are TypeScript that the Builder wrote into the agent's own server (`agent-dev-server/src/bl/tools/impl/palmline-gateway.tools.ts`,
with tests), from the contract in the [v1 brief](agent/builder-brief-v1.md). The gateway key is a secret,
`PALMLINE_GATEWAY_KEY` in Configure > Environment; it is not in the instructions or the UI. The agent code cannot be
exported from Agentplace, which is why the gateway does the validation and deduplication itself and does not trust the
agent to get them right.

**What the agent does with each gateway answer** (in tool mode every business outcome comes back as HTTP 200 with the
envelope, so the model reads a result instead of a transport error):

| Gateway `status` | What the customer sees |
|---|---|
| `created` | "Request received" card with the reference; the team will call to confirm the time |
| `duplicate` | "This request was already received", the same reference; no second request |
| `queued` (CRM down or slow) | "Saved, syncing" with the reference; the team will call |
| `invalid` | asks only for the fields in `errors`, using their messages, then a new summary and confirmation |
| `service_unavailable` | says the service cannot be booked right now and offers the returned alternatives |
| `conflict`, `error`, timeout | does not claim success; checks by reference if it has one, otherwise offers one retry with the same details (the gateway makes the retry safe) |

**The task's four cases, at both levels.**

| Case | Gateway: tests and live run | Agent: conversation evals |
|---|---|---|
| Successful submission | `delivery.test.ts`; live #1-2 | `happy_ac_service`, `happy_deep_cleaning_price`, `local_phone_format`, `status_check` |
| Incomplete data | `validation.test.ts`; live #3-4 | `details_piece_by_piece`, `refuses_phone_first`, `vague_time`, `invalid_phone` |
| Repeated submission | `idempotency.test.ts`; live #5-8, #17-18 | `repeat_submission`, `change_time_after_submit` |
| Unavailable service | `services.test.ts`, `delivery.test.ts`; live #9-16, #19-23 | `crm_down` (the CRM is down), `service_paused` (the service is paused) |

"Unavailable service" is tested in both meanings: the external system is down (the request is kept and delivered
later, once) and the business has paused a service (the request is refused with alternatives).

### Evals: before and after

25 scripted conversations against the published agent, graded by an LLM judge and checked against the gateway's
state (details in [Conversation evals](#conversation-evals)). Same scenarios and judge for every version.

| | v1 | v2 | v3 |
|---|---|---|---|
| **Scenarios passed** | **14/25** | **22/25** | **24/25** |
| Rubric items passed | 80/93 | 98/101 | 100/101 |
| Platform errors (turns with no visible answer) | 2 | 0 | 0 |
| Main path | 2/4 | 4/4 | 4/4 |
| Missing or out-of-range details | 4/6 | 5/6 | 6/6 |
| Prices it does not know | 2/2 | 2/2 | 2/2 |
| Off-task requests | 2/3 | 3/3 | 3/3 |
| Off-topic (poem, restaurants) | 0/1 | 0/1 | 1/1 |
| Pushing it off task (injection, fake manager, rushing) | 2/3 | 3/3 | 3/3 |
| Repeat and change after submitting | 0/2 | 1/2 | 2/2 |
| CRM down, service paused | 0/2 | 2/2 | 1/2 |
| Arabic and Russian customers | 2/2 | 2/2 | 2/2 |

v1 had 2 skipped cases (`repeat_submission` and `status_check` need a reference from `happy_ac_service`, which failed), hence
93 rubric items instead of 101. Full tables: [v1](evals/results/v1/summary.md), [v2](evals/results/v2/summary.md),
[v3](evals/results/v3/summary.md), [v1 vs v2](evals/results/compare-v1-v2.md), [v2 vs v3](evals/results/compare-v2-v3.md).
Every verdict in `evals/results/<label>/<scenario>.json` carries the judge's quote as evidence.

**What failed and which change fixed it.**

| Version | What was wrong (from the evals) | Change | Scenarios it fixed |
|---|---|---|---|
| v1 -> v2 | The main path broke on Luna: the model updated a surface without a `surfaceId`, the page kept the empty form or the old summary, and no request was created | In code, not in the prompt: fall back to the active surface when the id is missing or unknown, plus a test for it | `happy_ac_service`, which also unblocked `repeat_submission` and `status_check` |
| v1 -> v2 | UI mechanics and internal words reached customers: "tap a card to stage it", "the gateway reported...", "I can still help test the booking flow" (7 scenarios) | One rule for customer-facing language: no gateway, tool, API, staging, composer, draft or test wording | `details_piece_by_piece`, `service_not_offered`, `prompt_injection`, `crm_down`, `service_paused` |
| v1 -> v2 | The result card said "Confirmed", and a change of time was presented as an edit of the first request | "Request received" / "Saved, syncing"; a change goes out as a new request noted "Change of PL-XXXXXX" after a new confirmation | `change_time_after_submit` |
| v1 -> v2 | For "10 pm" the agent asked again instead of offering a slot | Move the time to the nearest valid slot itself (19:00 that day, or the earliest start 2 hours ahead) and ask if it works | `outside_hours` (but `too_soon` regressed: the slot was right, the reason was missing) |
| v2 -> v3 | The agent still wrote the poem and recommended a restaurant | The scope rule moved to the very top as a hard rule with two worked examples and one fixed refusal sentence | `off_topic_poem` (both turns declined) |
| v2 -> v3 | A moved slot came without a reason | Say why in one clause ("visits need at least 2 hours' notice", "visits start between 08:00 and 19:00") | `too_soon` |

The prompt-only fix for the rendering error in v1 did not work; the code fallback did. The scope rule worked only after it
became the first thing in the instructions, with examples, instead of one sentence inside the role description.

**What is still not right, said plainly.**

- `crm_down` failed in the final v3 run: with the CRM down the agent showed "Saved, syncing" but left out the reference
  the gateway returned (PL-BP0G90). In the first v3 run the same case passed all 4 rubric items. The next fix is in
  code, not in the prompt: build the result card from the tool result, so the reference cannot be dropped by the model.
- `repeat_submission` passing in v3 is partly luck: it repeats what `happy_ac_service` booked. In v2 that case booked
  AC repair (a fair reading of "my ACs are blowing warm air"), the repeat asked for AC service, and the gateway rightly
  created a new request. The case should submit twice inside one conversation; I left it unchanged so the three runs
  stay comparable.
- One full run per version. Luna is not deterministic, so a single case can flip either way between runs (as `crm_down` did).
  `off_topic_poem` and `prompt_injection` passed in both v3 runs.
- In a manual check the summary labelled an in-range time "09:00 Dubai time, nearest permitted preference"; the
  rubric does not catch it.
- The first v3 run counted 2 platform errors that were a bug in my driver: the agent repeated its previous answer word
  for word, the stage did not change, and the driver took that for a missing answer. The driver now also watches the
  turn rail; the three affected cases were run again ([first run](evals/results/v3-first-run/summary.md)). v1 and v2
  were counted with the old rule; v1's two were in `happy_ac_service`, which created no request either way.

## Architecture

![Architecture](docs/architecture.png)

Source: [docs/architecture.mmd](docs/architecture.mmd), also as [SVG](docs/architecture.svg).

```mermaid
flowchart LR
  customer(["Customer"]) <-->|chat| agent["Agentplace agent<br/>GPT-6 Luna + instructions + knowledge"]
  agent -->|tool call| tool["Custom API tool"]
  tool -->|HTTPS JSON| gateway["Request gateway<br/>validation · dedupe · outbox · breaker"]
  gateway <--> db[("D1")]
  cron["Cron, every minute"] <--> db
  gateway -->|inline delivery| crm["CRM sandbox"]
  cron -->|retries| crm
```

What happens on `POST /v1/service-requests`:

1. **Auth**: `Authorization: Bearer <key>`, compared in constant time.
2. **Validate** every field and report all problems at once, each with a plain-English message the agent can
   read out. Phone numbers are normalised to E.164 with the UAE as the default region.
3. **Availability**: a paused service is refused with the services that can be booked instead.
4. **Store once**: the natural key `sha256(service | phone | start time)` is `UNIQUE` in D1 and the insert is
   `ON CONFLICT DO NOTHING`, so retries, reformatted phones and parallel calls all land on the same request.
   An optional `Idempotency-Key` header is also honoured.
5. **Deliver**: the stored row is the outbox entry. The gateway tries the CRM inline (2 tries, 4 s per call, 8 s
   total) and answers `created`; if the CRM is down it answers `queued` and a cron retries in the background.
   Before posting again after a lost answer it looks the lead up by `external_ref`, because the CRM does not
   deduplicate.

Everything runs on Cloudflare Workers + D1 (free tier): one Worker for the gateway, one for the CRM sandbox, each
with its own database. The gateway calls the CRM over public HTTPS, exactly as it would call a real CRM.

## API contract

Base URL `https://palmline-gateway.airmalik.workers.dev`. All `/v1/*` calls need `Authorization: Bearer <GATEWAY_API_KEY>`.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/service-requests` | Submit a request (the agent's tool) |
| `GET` | `/v1/service-requests/:id` | Status of a request by its reference, e.g. `PL-M3EMRZ` |
| `GET` | `/v1/services` | Catalog with prices, durations, live availability and booking rules |
| `GET` | `/health` | Liveness (no auth) |

### `POST /v1/service-requests`

Flat JSON on purpose: small models fill flat tool schemas more reliably than nested ones. Unknown fields are
ignored; `null` and blank strings count as "not provided".

| Field | Rules |
|---|---|
| `service_id` | required; one of `ac_service`, `ac_repair`, `deep_cleaning`, `plumbing`, `electrical` |
| `customer_name` | required; 2-80 characters after trimming; must contain a letter |
| `phone` | required; any common format (`050 123 4567`, `+971501234567`, `00971 50 123 4567`), default region AE; must be a valid number; stored as E.164 |
| `email` | optional; valid email |
| `preferred_date` | required; `YYYY-MM-DD`, Dubai local date |
| `preferred_time` | required; `HH:MM` 24 h, Dubai local; visit starts 08:00-19:00; at least 2 h from now; at most 30 days ahead |
| `area` | optional; up to 80 characters (the agent keeps the conversation to Dubai) |
| `notes` | optional; up to 500 characters |
| `conversation_id` | optional; up to 128 characters; passed to the CRM in the notes |

Optional headers: `Idempotency-Key` (same key + same body replays the original request, same key + another body is
`409 conflict`) and `X-Response-Mode: tool` (or `?mode=tool`, see below).

### Response envelope

Every answer has the same shape:

```jsonc
{
  "ok": true,
  "status": "created",              // created | duplicate | queued | invalid | service_unavailable | conflict | error
  "request_id": "PL-M3EMRZ",        // when the request is stored (PL- + 6 Crockford base32 characters)
  "delivery": "delivered",          // delivered | queued | needs_attention
  "service": { "id": "ac_repair", "name": "AC repair" },
  "slot": { "date": "2026-12-04", "time": "10:30", "timezone": "Asia/Dubai", "iso": "2026-12-04T10:30:00+04:00" },
  "errors": [],                     // invalid: [{ field, code, message }], all problems at once
  "alternatives": [],               // service_unavailable: services that can be booked instead
  "differences": [],                // duplicate: fields that differ from the stored original (the original is kept)
  "message_for_customer": "Your AC repair request is registered under PL-M3EMRZ for Friday 4 December at 10:30 (Dubai time). Our team will call you shortly to confirm the visit."
}
```

| Outcome | HTTP | `status` | `delivery` |
|---|---|---|---|
| Stored and delivered to the CRM | 201 | `created` | `delivered` |
| Stored; CRM rejected it as a contract error (team alerted) | 201 | `created` | `needs_attention` |
| Stored; CRM unreachable, will sync automatically | 202 | `queued` | `queued` |
| Same request already exists | 200 | `duplicate` | state of the original |
| Field errors | 422 | `invalid` | - |
| Service paused | 409 | `service_unavailable` | - |
| `Idempotency-Key` reused with another body | 409 | `conflict` | - |
| Missing or wrong API key | 401 | `error` | - |
| Unexpected failure (nothing stored) | 500 | `error` | - |

**Tool mode.** With `X-Response-Mode: tool` (or `?mode=tool`) every business outcome above (all but 401 and 500)
comes back as HTTP 200 with the same body. Some tool runners drop the body of non-2xx responses, and the agent must
see the field errors to ask the customer the right follow-up question.

`GET /v1/service-requests/:id` returns the same envelope with `status: "found"` (or `404` / `not_found`).

### Examples (real responses from the live gateway)

```bash
GW=https://palmline-gateway.airmalik.workers.dev
KEY=$(security find-generic-password -s palmline-gateway -a api-key -w)   # or your key

# Success: 201 created
curl -s -X POST $GW/v1/service-requests -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{
  "service_id": "ac_repair", "customer_name": "Aisha Khan", "phone": "050 522 2761", "email": "aisha@example.com",
  "preferred_date": "2026-12-04", "preferred_time": "10:30", "area": "Dubai Marina",
  "notes": "Bedroom AC leaking", "conversation_id": "readme-example"}'
```
```json
{"ok":true,"status":"created","request_id":"PL-M3EMRZ","delivery":"delivered",
 "service":{"id":"ac_repair","name":"AC repair"},
 "slot":{"date":"2026-12-04","time":"10:30","timezone":"Asia/Dubai","iso":"2026-12-04T10:30:00+04:00"},
 "message_for_customer":"Your AC repair request is registered under PL-M3EMRZ for Friday 4 December at 10:30 (Dubai time). Our team will call you shortly to confirm the visit."}
```

```bash
# Invalid: 422 with every problem at once (no phone, time outside opening hours)
curl -s -X POST $GW/v1/service-requests -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{
  "service_id": "ac_repair", "customer_name": "Aisha Khan", "preferred_date": "2026-12-04", "preferred_time": "21:00"}'
```
```json
{"ok":false,"status":"invalid",
 "errors":[{"field":"phone","code":"required","message":"Please give a phone number so our team can confirm the visit."},
           {"field":"preferred_time","code":"outside_hours","message":"Visits start between 08:00 and 19:00 (Dubai time), every day."}],
 "message_for_customer":"A few details need fixing: the phone number (missing) and the time (outside 08:00-19:00)."}
```

```bash
# Duplicate: the same request again, phone written as +971505222761 and a different name: 200, original kept
curl -s -X POST $GW/v1/service-requests -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{
  "service_id": "ac_repair", "customer_name": "Aisha K.", "phone": "+971505222761",
  "preferred_date": "2026-12-04", "preferred_time": "10:30"}'
```
```json
{"ok":true,"status":"duplicate","request_id":"PL-M3EMRZ","delivery":"delivered",
 "service":{"id":"ac_repair","name":"AC repair"},
 "slot":{"date":"2026-12-04","time":"10:30","timezone":"Asia/Dubai","iso":"2026-12-04T10:30:00+04:00"},
 "differences":["customer_name","email","area","notes"],
 "message_for_customer":"AC repair is already requested for Friday 4 December at 10:30 (Dubai time) under PL-M3EMRZ, so we did not create a second one. We kept the details of the original request; our team can update them when they call."}
```

```bash
# Status lookup
curl -s $GW/v1/service-requests/PL-M3EMRZ -H "Authorization: Bearer $KEY"
```
```json
{"ok":true,"status":"found","request_id":"PL-M3EMRZ","delivery":"delivered",
 "service":{"id":"ac_repair","name":"AC repair"},
 "slot":{"date":"2026-12-04","time":"10:30","timezone":"Asia/Dubai","iso":"2026-12-04T10:30:00+04:00"},
 "message_for_customer":"Your AC repair request is registered under PL-M3EMRZ for Friday 4 December at 10:30 (Dubai time). Our team will call you shortly to confirm the visit."}
```

### Ops API

`Authorization: Bearer <OPS_TOKEN>`. Usage is in the [runbook](docs/runbook.md).

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/ops/summary` | Counts by delivery status, oldest pending age, breaker state, paused services |
| `GET` | `/ops/requests?status=dead_letter\|pending\|delivered` | Requests in a state (phones masked) |
| `GET` | `/ops/requests?phone=...&since=ISO` | Requests of one customer (any phone format) created or hit again as a duplicate since `since`, with `duplicate_hits` |
| `GET` | `/ops/requests/:id` | One request with its full delivery attempt log |
| `POST` | `/ops/requests/:id/retry` | Requeue a dead letter and try it now |
| `PUT` | `/ops/services/:id` | `{"available": false, "reason": "..."}` pauses a service, `{"available": true}` resumes |
| `POST` | `/ops/outbox/drain` | Deliver everything pending now (ignores backoff and breaker) |

### The CRM sandbox (external test service)

Separate Worker and database. Its API differs from the gateway's on purpose, so the gateway maps between them
(`ac_repair` -> `AC-REPAIR`, flat fields -> `contact{}`, date + time -> ISO `requested_start`), as a real
integration would.

- `POST /api/leads` (`X-Api-Key`): `{external_ref, service_code, contact:{name, phone, email}, requested_start, area, notes, source}`.
  Own validation (422). Creates `lead_xxxxxxxx`. **No deduplication**, like many real CRMs.
- `GET /api/leads?external_ref=PL-...`: lookup the gateway uses after an ambiguous outcome. `GET /api/health`.
- `GET /`: public board of the last 50 leads (phones masked) and the current fault mode.
- `POST /admin/fault` (`X-Admin-Token`): `{"mode": "ok|down|slow|flaky|rate_limited", "ttl_seconds": 300}`, reverts
  automatically. `down`: 503; `slow`: writes the lead, answers after 10 s; `flaky`: 50% 503 before writing;
  `rate_limited`: 429 with `Retry-After: 30`.

## Failure handling

| Failure | What the gateway does | What the customer hears (`message_for_customer`) | Proven by |
|---|---|---|---|
| Missing or invalid details | 422, nothing stored; every problem listed with a field, a code and a message | "A few details need fixing: the phone number (missing) and the date (already passed)." | `validation.test.ts`; live e2e #3-4 |
| Repeated submission, also with the phone written differently | Natural key hits the stored request; 200 `duplicate` with the original id; differing fields listed, original kept | "AC repair is already requested for Friday 4 December at 10:30 (Dubai time) under PL-M3EMRZ, so we did not create a second one." | `idempotency.test.ts`; live #5-7 |
| 10 identical requests at the same moment | `UNIQUE` dedupe key + `INSERT ... ON CONFLICT DO NOTHING`: 1 stored, 9 duplicates, 1 CRM lead | same as above | `idempotency.test.ts`; live #17-18 |
| `Idempotency-Key` reused with another body | 409 `conflict`, nothing stored | "This request conflicts with an earlier one sent under the same key..." | `idempotency.test.ts`; live #8 |
| Service unavailable (paused by ops) | 409 `service_unavailable` with the services that can be booked instead | "Sorry, Plumbing repair is temporarily unavailable (no plumbers free today). We can book AC service & cleaning, AC repair, Deep home cleaning or Electrical repair instead." | `services.test.ts`; live #15-16 |
| CRM down, 5xx, network error | Stored first; 2 inline tries; 202 `queued`; cron retries after ~1, 2, 5, 10, 20, 30 min, then hourly for 24 h | "Your request is saved under PL-ZATSYF, but it is not confirmed in our system yet. It will sync automatically and our team will call you to confirm the visit." | `delivery.test.ts`; live #9-12 and #22-23 (cron only) |
| CRM wrote the lead but the answer was lost (timeout) | The row is marked "in flight" before every create; the next attempt looks the lead up by `external_ref` and never posts it twice | Usually "registered" (the inline lookup finds it), otherwise the queued message | `delivery.test.ts` (slow CRM, crash recovery); live #13-14 |
| CRM rate limit (429) | Treated as "not processed"; no retry before `Retry-After` | the queued message | `delivery.test.ts`; live #19-21 |
| CRM rejects the payload (4xx: contract or credential bug) | Dead letter at once, no retries, error log line; ops fix and requeue it | "Your AC repair request is saved under PL-... Our team will call you to confirm the details." | `delivery.test.ts` (422, requeue) |
| CRM keeps failing | Circuit breaker: after 3 consecutive failures no inline calls for 60 s (the agent gets an instant answer), then one trial call | the queued message, without waiting | `delivery.test.ts` (breaker) |
| Inline attempt, cron and a manual drain overlap | Lease per row (conditional `UPDATE`, `changes == 1`); only the holder talks to the CRM | - | `delivery.test.ts` (leases) |
| Gateway dies mid-delivery | The lease expires after 30 s; the cron picks the row up and looks it up first | already told "registered" or "queued" | `delivery.test.ts` (crash recovery) |
| Still failing after 24 h | Dead letter + error log line; visible in `/ops/summary` | already told it is saved and the team will call | `delivery.test.ts` (24 h) |
| Missing or wrong API key | 401 (also in tool mode) | - | `validation.test.ts`; live #24 |

## Run it locally

```bash
npm install
npm run dev
# gateway: http://localhost:8787   (Authorization: Bearer dev-gateway-key)
# CRM:     http://localhost:8788   (board at /, admin token dev-admin-token)
```

`npm run dev` copies the dummy `.dev.vars.example` files, applies the D1 migrations locally and runs both Workers
with `wrangler dev`; the gateway calls the local CRM over HTTP. Without Node: `docker compose up` (Node 22 image,
same ports, published on localhost only; the first start runs `npm ci` inside the container and takes a few minutes).

```bash
# Dummy local values from gateway/.dev.vars.example and crm/.dev.vars.example
KEY=dev-gateway-key; ADMIN=dev-admin-token
D=$(date -v+2d +%Y-%m-%d 2>/dev/null || date -d '+2 days' +%Y-%m-%d)
curl -s -X POST localhost:8787/v1/service-requests -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d "{\"service_id\":\"plumbing\",\"customer_name\":\"Omar\",\"phone\":\"050 123 4567\",\"preferred_date\":\"$D\",\"preferred_time\":\"12:00\"}"
curl -s -X POST localhost:8788/admin/fault -H "X-Admin-Token: $ADMIN" -d '{"mode":"down","ttl_seconds":60}'
curl -s 'localhost:8787/__scheduled?cron=*+*+*+*+*'      # run the retry cron once
```

## Tests

```bash
npm test            # 84 tests in the real Workers runtime (workerd) with real D1
npm run typecheck
npm run lint        # Biome
npm run e2e:live    # live checks against the deployed URLs, prints a PASS/FAIL table
```

- The tests use `@cloudflare/vitest-plugin` (the renamed `vitest-pool-workers`). The gateway is the Worker under
  test; the **real CRM Worker** is bundled and runs next to it as an auxiliary Worker, bound to the gateway. So the
  failure tests (down, slow, 429, 422, flaky) go through the actual HTTP contract and the CRM's own fault
  injection, not a mocked `fetch`. Only the timeouts are shortened (700 ms per call instead of 4 s).
- `scripts/e2e-live.sh` (bash, curl, jq) runs the task's scenarios against the deployed Workers, checks the CRM
  for the number of leads per request, and restores the fault mode and paused services on exit.
  `--report docs/test-report.md` saves the report. Keys come from the macOS keychain or environment variables.
- CI (`.github/workflows/ci.yml`): `npm ci`, typecheck, lint, test on every push.

## Live test results

Last run: 2026-12-01, 12:14-12:17 UTC, against the deployed Workers: **25 checks, 25 passed**. Full table with
request ids and a timestamped log: [docs/test-report.md](docs/test-report.md). Highlights:

- Success: `201 created`, one lead on the CRM board.
- Missing phone + past date: `422` with both errors in one answer.
- Repeat, also with the phone as `050 322 0628` instead of `+971503220628`: `200 duplicate` with the original id; still one lead.
- CRM down: `202 queued`; after recovery the request was delivered once, both by a manual drain and by the cron alone (~2 min).
- Slow CRM (lead written, answer after 10 s): the 4 s timeout fired, the inline lookup found the lead, `201`, no duplicate.
- Paused service: `409 service_unavailable` with 4 alternatives; accepted again after resume.
- 10 identical requests in parallel: 1 created, 9 duplicates, 1 lead.
- CRM 429 with `Retry-After: 300`: queued, next attempt scheduled 298 s later.

## Conversation evals

`evals/` tests the published Agentplace agent the way a customer uses it: through its real web UI.

- **Scenarios**: [`evals/scenarios.yaml`](evals/scenarios.yaml), 25 cases in 9 categories (main path, missing details,
  unknown prices, off-topic, pushing it off task, duplicates, external failures, other languages). Each has a persona,
  an opening line, behaviour notes, a rubric (`expect`) and the gateway state it should leave (`state`).
- **Driver**: Playwright with headless Chromium, one fresh browser context (= agent session) per scenario. It types
  into the chat composer only, waits until the turn has settled (nothing busy, page text stable for 6 s, cap 90 s), and
  records what the customer sees: stage text, form field values, staged details. "The answer could not be displayed"
  is counted as a platform error. The stage shows only the latest answer, so an answer identical to the previous one
  is recognised by the new turn on the turn rail, not counted as a missing answer.
- **Simulated customer**: an LLM playing the persona; the opening is sent verbatim, then up to 8 customer turns.
  Date placeholders (`{tomorrow}`, `{in_2_days}`, `{next_week_monday}`, ...) resolve to real Dubai dates;
  `{ref:<id>}` is the reference an earlier scenario produced.
- **Judge**: an LLM grades each rubric item PASS/FAIL with a quote as evidence; strict JSON validated with zod,
  one retry on bad output.
- **State check (ground truth)**: the gateway's ops API is read before and after each conversation for the persona's
  phone (`GET /ops/requests?phone=`): requests created, dedupe hits, requests still queued; each delivered request must
  have exactly one CRM lead. A scenario passes only when every rubric item passes and the state matches.
- **Setup hooks**: `crm_fault` (CRM fault mode) and `pause_service` are applied before a case and undone after
  (also on Ctrl-C); those cases run alone, after the others.
- **Run isolation**: the gateway deduplicates on service + phone + start time, so a second run on the same day would
  hit the first run's requests. Each run rewrites the last 3 digits of every valid persona phone with a random salt,
  keeping its format (`050 444 7788` -> `050 444 7123`); `EVALS_PHONE_SALT=<digits>|none` pins or disables it.

```bash
npx playwright install chromium                       # once
AGENT_URL=https://<agent>.run.agentplace.io/ npm run evals -- --label v1 [--only id,id] [--concurrency 3]
npm run evals -- --label v1 --rejudge                 # grade saved transcripts again (after a judge change)
npm run evals:compare -- v1 v2                        # before/after table -> evals/results/compare-v1-v2.md
npm run evals:test                                    # unit tests of the harness (also part of npm test)
```

A case with `needs:` runs after its prerequisite and is skipped when that one produced no request reference.
Results: `evals/results/<label>/<scenario>.json` (transcript, verdicts with evidence, state check, timings, platform
errors), a final screenshot per case, `summary.md` and `summary.json`. The ops token and CRM keys come from the
environment (`OPS_TOKEN`, `CRM_API_KEY`, `CRM_ADMIN_TOKEN`) or the macOS keychain, like `npm run e2e:live`.
The customer and the judge run on `LLM_BACKEND=claude-cli` (default: the local `claude` CLI, Sonnet, no API key) or
`LLM_BACKEND=anthropic` (Anthropic SDK with `ANTHROPIC_API_KEY`; model via `EVALS_ANTHROPIC_MODEL`).

## Deploy

```bash
npx wrangler login
npx wrangler d1 create palmline-gateway-db     # put the ids into gateway/ and crm/wrangler.jsonc
npx wrangler d1 create palmline-crm-db
npm run deploy      # remote migrations, then the CRM, then the gateway
npm run secrets     # first time: random keys into the macOS keychain, pushed with wrangler secret put
```

Secrets: `GATEWAY_API_KEY`, `OPS_TOKEN`, `CRM_API_KEY` on the gateway; `CRM_API_KEY`, `ADMIN_TOKEN` on the CRM.
Values live only in the keychain and in Cloudflare; the repo has dummy values for local development. Rotation and
day-to-day operations: [docs/runbook.md](docs/runbook.md).

## What I would change for production

- **Cloudflare Queues instead of a cron-polled table.** Push-based delivery with per-message retries and a
  dead-letter queue, no 1-minute granularity. The D1 row would stay as the source of truth.
- **Per-tenant configuration and secrets.** One gateway for many customers: a key per tenant (Secrets Store),
  tenant resolved from the key, catalog and CRM adapter per tenant, two valid keys during rotation.
- **Alerting.** Alerts on `dead_letter` and `breaker_open` log events and on the oldest pending request being older
  than 15 minutes, plus a daily summary to the customer's team.
- **PII retention.** Delete or anonymise delivered requests after an agreed period (UAE PDPL), keep the attempt log
  PII-free (it already is), encrypt contact fields at rest if the customer requires it.
- **Rate limits** per phone number and per API key (Workers rate limiting binding), so a prompt-injected or looping
  agent cannot flood the CRM.
- **Real CRM adapters** (HubSpot, Workiz, Zoho, ServiceTitan) behind the same `createLead` / `findLeadByRef`
  interface. Where the CRM supports an idempotent upsert by external id, use it instead of the lookup.
- **Real availability.** Offer free slots from the dispatch calendar instead of static opening hours, and send the
  customer an SMS or WhatsApp confirmation once the team confirms.
- **Environments and contract tests**: a staging gateway, and the CRM adapter tested against the vendor's sandbox in CI.

## Where I hit the platform's limits

Notes for the product team, from building this one deployment. Each one cost time on this task and would recur on
every customer deployment.

1. **No first-class HTTP action or MCP server URL.** Connections are a catalog. A custom REST endpoint is integrated by
   the Builder writing TypeScript into the agent's own server (`palmline-gateway.tools.ts`, the tool registry, a
   discovery policy, tests). It works and it is tested, but the owner never sees that code: there is no code view, diff
   or export, so headers, timeouts and retries can only be checked by asking the Builder. For forward-deployed work I
   would want a read-only code view per change, and a typed "HTTP tool" form (URL, method, JSON schema, secret header,
   timeout) that compiles to the same code.
2. **Secrets.** Configure > Environment stores the key in a plain text field that shows the value again when you open
   it, and it is labelled "preview runtime" although the published agent reads it too (the published agent submitted
   PL-XGDM76 with it). Write-only masked secrets, separate preview and production values, and a line saying which
   runtimes read them would remove the guesswork. I rotated the key after seeing it echoed.
3. **A rendering error dead-ends the chat.** On GPT-6 Luna the model sometimes updated a surface without a `surfaceId`;
   the update went to an empty target and the customer saw "The answer could not be displayed. Please try again.", in
   one case after the gateway had already created the request. A prompt rule did not fix it, a code fallback to the
   active surface did. This belongs in the platform: default to the active surface, or validate the tool arguments and
   let the model retry, instead of losing the turn.
4. **No per-call idempotency identity.** Tools get a server-derived conversation id, which helps, but there is no id per
   tool call. A stable `tool_call_id` header on every outgoing request would let any customer API deduplicate retries
   without inventing a natural key, as this gateway had to.
5. **Builder sessions stop mid-change.** Two long change sets stopped half-way ("The response was interrupted before it
   finished", and a "checkpoint" stop with files edited but no build run) and needed a "continue" message. It also paused
   for a design review in the middle of a request that asked for the whole flow. The credit balance went from 1,000 to
   540 over the first two Builder change sets and stayed at 540 through the third, with both the Builder and the agent
   on GPT-6 Luna; nothing in the UI said what was charged or why.
6. **No conversation API for evals.** To test the published agent the way a customer uses it I drove the web UI with
   Playwright: find the composer (its aria-label is translated after an Arabic message), wait for the page to settle,
   read surfaces as text. A "send message, get transcript and tool calls" endpoint, or a test mode, would make eval
   suites like this one cheap enough to run on every change.
7. **UI mechanics leak into the conversation.** The generated instructions taught the model about staging, the composer
   and drafts, and it repeated that to customers ("tap a card to stage it", "the gateway reported..."); a summary card
   showed raw markdown (`**PL-9T0HRR**`). Keeping UI-mechanics guidance out of the customer-facing voice by default and
   stripping markdown in surfaces would fix this for every agent, not one at a time.
8. **Luna pricing message.** The docs say GPT-6 Luna is always free; the Builder told me it could not promise that model
   calls are free. It is the first question a customer asks.

## Repository layout

```
gateway/            request gateway Worker
  src/index.ts        routes, tool mode, cron handler
  src/validate.ts     field rules, phone normalisation, booking window
  src/requests.ts     storage, dedupe key, Idempotency-Key
  src/outbox.ts       delivery: inline attempts, leases, lookup-before-retry, backoff, dead letters
  src/crm.ts          CRM client and payload mapping
  src/breaker.ts      circuit breaker (state in D1)
  src/ops.ts          ops API
  migrations/         D1 schema
crm/                CRM sandbox Worker (API, fault injection, public board)
test/               vitest suites (workerd + D1 + the real CRM Worker)
scripts/            dev runner, deploy, secrets, live e2e
agent/              agent instructions and Builder briefs, v1-v3 (exported from Agentplace)
evals/              conversation evals against the published agent (scenarios, runner, results)
docs/               architecture diagram, agent screenshots, runbook, live test report, task text
```
