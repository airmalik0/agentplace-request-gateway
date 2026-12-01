# Runbook: Palmline request gateway

For the team that operates the gateway between the Agentplace agent and the CRM. Every command below is copy-paste;
replace `$OPS` with the ops token.

```bash
GW=https://palmline-gateway.airmalik.workers.dev
OPS=$(security find-generic-password -s palmline-gateway -a ops-token -w)
auth=(-H "Authorization: Bearer $OPS")
```

## Daily check (30 seconds)

```bash
curl -s "${auth[@]}" $GW/ops/summary | jq
```

```json
{ "requests": { "pending": 0, "delivered": 42, "dead_letter": 0 },
  "oldest_pending_age_seconds": null,
  "breaker": { "state": "closed", "consecutive_failures": 0, "open_until": null },
  "paused_services": [] }
```

Healthy means: `dead_letter` is 0 (or unchanged since you last handled them), `oldest_pending_age_seconds` is empty
or under 15 minutes, the breaker is `closed`. Every request also appears on the CRM side; customers whose request is
still `pending` were told it is saved and that the team will call them.

## What the signals mean

| Signal (log event or summary field) | Meaning | Do this |
|---|---|---|
| `delivery_queued` (warn) | A CRM call failed; the request is saved and will be retried (1, 2, 5, 10, 20, 30 min, then hourly) | Nothing, unless it repeats for many requests |
| `breaker_open` (warn), `breaker.state: open` | 3 CRM calls failed in a row; for 60 s the gateway does not call the CRM inline and answers "queued" at once | Check the CRM status page / `GET <crm>/api/health`. It closes by itself when a trial call succeeds |
| `oldest_pending_age_seconds` > 900 | Requests have not reached the CRM for 15+ minutes | CRM outage or wrong CRM credentials. Look at `last_error` of pending requests (below) |
| `dead_letter` (error) | Gave up on a request: the CRM rejected it (4xx) or it kept failing for 24 h | Call the customer (phone in the CRM or ask the developer), then fix and requeue (below) |
| `unhandled_error` (error) | A bug in the gateway; the agent got a 500 and told the customer to try again | Send the log line to the developer |

## Read the logs

Logs are structured JSON lines (Workers Logs, observability is enabled). Phones are masked to the last 4 digits.

- Dashboard: Cloudflare > Workers & Pages > `palmline-gateway` > Logs. Filter by `event` (`service_request`,
  `crm_call`, `delivered`, `delivery_queued`, `dead_letter`, `breaker_open`) or by `request_id`.
- Live tail from a terminal: `npx wrangler tail palmline-gateway --format json`.
- Full story of one request, including every CRM call with status code and latency:

```bash
curl -s "${auth[@]}" $GW/ops/requests/PL-M3EMRZ | jq
```

## Pending and dead-letter requests

```bash
curl -s "${auth[@]}" "$GW/ops/requests?status=pending" | jq '.requests[] | {request_id, attempts, next_attempt_at, last_error}'
curl -s "${auth[@]}" "$GW/ops/requests?status=dead_letter" | jq '.requests[] | {request_id, service_id, slot, last_error}'
# One customer's requests (any phone format), with how often each was asked for again (duplicate_hits)
curl -s "${auth[@]}" "$GW/ops/requests?phone=050%20123%204567" | jq '.requests[] | {request_id, slot, delivery_status, duplicate_hits}'
```

`last_error` tells you why: `HTTP 503 ...` or `timeout` (CRM unavailable), `HTTP 401 ...` (CRM key wrong, see key
rotation), `HTTP 422 validation_failed: ...` (the CRM refused a field: a mapping problem for the developer).

**Requeue a dead letter** once the cause is fixed. It is tried immediately; it first checks whether the CRM already
has the lead, so requeueing can never create a duplicate:

```bash
curl -s -X POST "${auth[@]}" $GW/ops/requests/PL-M3EMRZ/retry | jq '{result, request: .request.delivery_status}'
```

**Deliver everything pending now** (for example right after a CRM outage ends, instead of waiting for the backoff):

```bash
curl -s -X POST "${auth[@]}" $GW/ops/outbox/drain | jq
```

## Pause or resume a service

When a service cannot be booked (no technician, holiday, supplier problem). The agent immediately offers the other
services. The reason is read to customers, so write it for them:

```bash
curl -s -X PUT "${auth[@]}" -H 'Content-Type: application/json' $GW/ops/services/plumbing \
  -d '{"available": false, "reason": "no plumbers free until Sunday"}'
curl -s -X PUT "${auth[@]}" -H 'Content-Type: application/json' $GW/ops/services/plumbing -d '{"available": true}'
```

Service ids: `ac_service`, `ac_repair`, `deep_cleaning`, `plumbing`, `electrical`. Prices and names live in
`gateway/src/catalog.ts` (a code change and deploy).

## Rotate keys

All keys live in the macOS keychain of the operator's machine and in Cloudflare; never in the repository.

| Keychain service / account | Used by | Cloudflare secret |
|---|---|---|
| `palmline-gateway` / `api-key` | Agentplace custom API tool (Authorization header) | gateway `GATEWAY_API_KEY` |
| `palmline-gateway` / `ops-token` | this runbook | gateway `OPS_TOKEN` |
| `palmline-crm` / `api-key` | gateway -> CRM | gateway `CRM_API_KEY` and CRM `CRM_API_KEY` |
| `palmline-crm` / `admin-token` | CRM fault injection (testing) | CRM `ADMIN_TOKEN` |

```bash
# 1. New value into the keychain (example: the key the agent uses)
security add-generic-password -U -s palmline-gateway -a api-key -w "$(openssl rand -hex 32)"
# 2. Push all secrets to Cloudflare (takes effect within seconds, no deploy needed)
npm run secrets
```

The gateway accepts one API key at a time, so rotating `api-key` means: push the new key, then immediately update the
secret in the Agentplace custom API tool; calls in between get 401 and the agent apologises. Do it at a quiet hour.
For the CRM key, both Workers are updated by the same `npm run secrets`.

## Deploy a change

```bash
npm ci && npm test && npm run deploy      # migrations, CRM, gateway
npm run e2e:live                           # live smoke test, restores CRM fault mode and services at the end
```

Roll back: Cloudflare > Workers & Pages > `palmline-gateway` > Deployments > roll back to the previous version
(or `npx wrangler rollback --name palmline-gateway`). Database migrations are additive; check before rolling back
across one.

## Testing failures on purpose (sandbox CRM only)

```bash
CRM=https://palmline-crm.airmalik.workers.dev
ADMIN=$(security find-generic-password -s palmline-crm -a admin-token -w)
curl -s -X POST $CRM/admin/fault -H "X-Admin-Token: $ADMIN" -d '{"mode":"down","ttl_seconds":120}'
# modes: ok | down | slow | flaky | rate_limited; reverts to ok after ttl_seconds (default 300)
```

Watch the result on the board: https://palmline-crm.airmalik.workers.dev
