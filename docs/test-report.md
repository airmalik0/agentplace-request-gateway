# Live end-to-end test report

- Run: 2026-12-01T12:14:16Z to 2026-12-01T12:16:55Z (UTC)
- Gateway: https://palmline-gateway.airmalik.workers.dev
- CRM sandbox: https://palmline-crm.airmalik.workers.dev (board: https://palmline-crm.airmalik.workers.dev/)
- Code: commit 9eb57b1
- Result: **25 passed, 0 failed**

| # | Scenario | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Successful submission | `201 created delivered` | `201 created delivered` | **PASS** |
| 2 | Successful submission: CRM has the lead | `1 lead` | `1 lead` | **PASS** |
| 3 | Incomplete data (missing phone + past date) | `422 invalid phone:required,preferred_date:in_the_past` | `422 invalid phone:required,preferred_date:in_the_past` | **PASS** |
| 4 | Incomplete data in tool mode (HTTP 200, same envelope) | `200 invalid 4 errors` | `200 invalid 4 errors` | **PASS** |
| 5 | Repeated submission | `200 duplicate PL-50DE6Z` | `200 duplicate PL-50DE6Z` | **PASS** |
| 6 | Repeated submission, reformatted phone | `200 duplicate PL-50DE6Z` | `200 duplicate PL-50DE6Z` | **PASS** |
| 7 | Repeated submission: still one CRM lead | `1 lead` | `1 lead` | **PASS** |
| 8 | Idempotency-Key reused with another body | `409 conflict` | `409 conflict` | **PASS** |
| 9 | CRM down: request saved and queued | `202 queued queued` | `202 queued queued` | **PASS** |
| 10 | CRM down: nothing in the CRM yet | `0 leads` | `0 leads` | **PASS** |
| 11 | CRM back + drain: delivered | `delivered` | `delivered` | **PASS** |
| 12 | CRM back + drain: exactly one lead | `1 lead` | `1 lead` | **PASS** |
| 13 | Slow CRM: answered within the inline budget | `201 created delivered` | `201 created delivered` | **PASS** |
| 14 | Slow CRM: lookup by external_ref, no duplicate lead | `1 lead` | `1 lead` | **PASS** |
| 15 | Unavailable service | `409 service_unavailable 4 alternatives` | `409 service_unavailable 4 alternatives` | **PASS** |
| 16 | Service resumed: accepted again | `201 created` | `201 created` | **PASS** |
| 17 | 10 parallel identical requests | `1 created, 9 duplicate, 1 id` | `1 created, 9 duplicate, 1 id` | **PASS** |
| 18 | 10 parallel identical requests: CRM leads | `1 lead` | `1 lead` | **PASS** |
| 19 | CRM 429: queued | `202 queued` | `202 queued` | **PASS** |
| 20 | CRM 429: next attempt not before Retry-After (300 s) | `true` | `true` | **PASS** |
| 21 | CRM 429 then ok + drain: one lead | `1 lead` | `1 lead` | **PASS** |
| 22 | Cron retry (no manual drain): delivered | `delivered by cron` | `delivered by cron` | **PASS** |
| 23 | Cron retry: exactly one lead | `1 lead` | `1 lead` | **PASS** |
| 24 | No API key | `401` | `401` | **PASS** |
| 25 | Breaker closed at the end | `closed` | `closed` | **PASS** |

## Run log

```
2026-12-01T12:14:16Z CRM fault mode -> ok
2026-12-01T12:14:17Z success: HTTP 201 PL-50DE6Z
2026-12-01T12:14:18Z incomplete: HTTP 422 A few details need fixing: the phone number (missing) and the date (already passed).
2026-12-01T12:14:19Z repeat with phone '050 322 0628': HTTP 200 PL-50DE6Z
2026-12-01T12:14:21Z CRM fault mode -> down
2026-12-01T12:14:22Z crm down: HTTP 202 PL-M5Z5FV Your request is saved under PL-M5Z5FV, but it is not confirmed in our system yet. It will sync automatically and our team will call you to confirm the visit.
2026-12-01T12:14:23Z CRM fault mode -> ok
2026-12-01T12:14:24Z ops drain: {"picked":1,"delivered":1,"queued":0,"dead_lettered":0}
2026-12-01T12:14:25Z CRM fault mode -> slow
2026-12-01T12:14:30Z slow crm: HTTP 201 PL-EW4558 delivery=delivered in 5 s
2026-12-01T12:14:31Z CRM fault mode -> ok
2026-12-01T12:14:39Z ops drain: {"picked":0,"delivered":0,"queued":0,"dead_lettered":0}
2026-12-01T12:14:40Z slow crm attempts: ["inline:create:ambiguous","inline:lookup:found"]
2026-12-01T12:14:41Z paused: HTTP 409 Sorry, Plumbing repair is temporarily unavailable (no plumbers free today). We can book AC service & cleaning, AC repair, Deep home cleaning or Electrical repair instead.
2026-12-01T12:14:42Z resumed: HTTP 201 PL-2E9Z75
2026-12-01T12:14:43Z parallel: 1 created, 9 duplicate, 1 id (PL-TE6J4C)
2026-12-01T12:14:44Z CRM fault mode -> rate_limited
2026-12-01T12:14:45Z 429: next attempt in 298s
2026-12-01T12:14:45Z CRM fault mode -> ok
2026-12-01T12:14:46Z ops drain: {"picked":1,"delivered":1,"queued":0,"dead_lettered":0}
2026-12-01T12:14:47Z CRM fault mode -> down
2026-12-01T12:14:48Z cron: PL-RF8B4M queued (202), CRM back, waiting for the cron
2026-12-01T12:14:49Z CRM fault mode -> ok
2026-12-01T12:16:54Z cron: PL-RF8B4M delivered; attempts ["inline:create:ambiguous","inline:lookup:ambiguous","cron:lookup:not_found","cron:create:created"]
2026-12-01T12:16:55Z summary: {"requests":{"pending":0,"delivered":15,"dead_letter":0},"breaker":"closed"}
```
