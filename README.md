# Palmline request gateway

Integration code that takes an AI agent built in [Agentplace](https://agentplace.io) into a customer's systems.

**Palmline Home Services** is a fictional home-services company in Dubai. Its Agentplace agent lets a customer pick
one of 5 services and submit a request with contact details and a preferred time. The agent calls this gateway
through an Agentplace custom API tool; the gateway validates the request, makes sure it is never created twice,
stores it and delivers it to the customer's CRM. The CRM here is a sandbox we also deploy (the "external test
service"), with its own API shape, no deduplication and switchable failure modes.

| | URL |
|---|---|
| Gateway API | https://palmline-gateway.airmalik.workers.dev (health: [`/health`](https://palmline-gateway.airmalik.workers.dev/health)) |
| CRM sandbox board (public, read-only) | https://palmline-crm.airmalik.workers.dev |
| Live test report | [docs/test-report.md](docs/test-report.md) |
| Ops runbook | [docs/runbook.md](docs/runbook.md) |

<!-- AGENT SECTION: filled in by Malik -->

<!-- END AGENT SECTION -->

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
same ports, published on localhost only).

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
  is counted as a platform error.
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

<!-- PLATFORM NOTES -->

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
evals/              conversation evals against the published agent (scenarios, runner, results)
docs/               architecture diagram, runbook, live test report, task text
```
