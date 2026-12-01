#!/usr/bin/env bash
# Live end-to-end checks against the deployed gateway and mock CRM. Prints a Markdown report with a PASS/FAIL table.
#
#   bash scripts/e2e-live.sh                         # print the report
#   bash scripts/e2e-live.sh --report docs/test-report.md   # also save it
#
# Needs bash, curl and jq. Keys come from the macOS keychain (see scripts/secrets.sh) or from the environment:
# GATEWAY_API_KEY, OPS_TOKEN, CRM_API_KEY, CRM_ADMIN_TOKEN. Fault mode and paused services are restored on exit.
set -uo pipefail

GW=${GATEWAY_URL:-https://palmline-gateway.airmalik.workers.dev}
CRM=${CRM_URL:-https://palmline-crm.airmalik.workers.dev}
REPORT=""
if [[ "${1:-}" == "--report" ]]; then REPORT=${2:?--report needs a file path}; fi

secret() {
  local name=$1 service=$2 account=$3 value=${!1:-}
  if [[ -z "$value" ]]; then
    value=$(security find-generic-password -s "$service" -a "$account" -w 2>/dev/null) || {
      echo "Missing $name: set it in the environment or run scripts/secrets.sh" >&2
      exit 2
    }
  fi
  printf '%s' "$value"
}
GATEWAY_API_KEY=$(secret GATEWAY_API_KEY palmline-gateway api-key)
OPS_TOKEN=$(secret OPS_TOKEN palmline-gateway ops-token)
CRM_API_KEY=$(secret CRM_API_KEY palmline-crm api-key)
CRM_ADMIN_TOKEN=$(secret CRM_ADMIN_TOKEN palmline-crm admin-token)

TMP=$(mktemp -d)
ROWS=()
LOG=()
PASSED=0
FAILED=0

now_utc() { date -u +%Y-%m-%dT%H:%M:%SZ; }
log() { LOG+=("$(now_utc) $*"); }

# Dubai-local date N days from now (portable: jq does the arithmetic, Dubai is UTC+4 without DST).
dubai_date() { jq -nr --argjson d "$1" 'now + $d * 86400 + 4 * 3600 | strftime("%Y-%m-%d")'; }
# A random valid UAE mobile number, so every run creates fresh requests.
random_phone() { printf '+97150%07d' $(((RANDOM * 32768 + RANDOM) % 10000000)); }
# The same number written the way a customer would say it: 050 123 4567.
local_format() { local n="0${1:4}"; printf '%s %s %s' "${n:0:3}" "${n:3:3}" "${n:6}"; }

# req METHOD URL [JSON] [extra curl args...] -> sets STATUS and BODY
req() {
  local method=$1 url=$2 data=${3:-}
  shift 3 2>/dev/null || shift $#
  local args=(-s -o "$TMP/body" -w '%{http_code}' -X "$method" "$url" "$@")
  [[ -n "$data" ]] && args+=(-H 'Content-Type: application/json' --data "$data")
  STATUS=$(curl "${args[@]}")
  BODY=$(cat "$TMP/body")
}
gw() { req "$1" "$GW$2" "${3:-}" -H "Authorization: Bearer $GATEWAY_API_KEY" "${@:4}"; }
ops() { req "$1" "$GW/ops$2" "${3:-}" -H "Authorization: Bearer $OPS_TOKEN"; }
fault() { req POST "$CRM/admin/fault" "$1" -H "X-Admin-Token: $CRM_ADMIN_TOKEN"; log "CRM fault mode -> $(jq -r .mode <<<"$BODY")"; }
drain() { ops POST /outbox/drain; log "ops drain: $(jq -c '{picked, delivered, queued, dead_lettered}' <<<"$BODY")"; }
leads() {
  req GET "$CRM/api/leads?external_ref=$1" "" -H "X-Api-Key: $CRM_API_KEY"
  jq '.leads | length' <<<"$BODY"
}
field() { jq -r "$1" <<<"$BODY"; }

check() {
  local scenario=$1 expected=$2 actual=$3 result=PASS
  if [[ "$actual" == "$expected" ]]; then PASSED=$((PASSED + 1)); else result=FAIL; FAILED=$((FAILED + 1)); fi
  ROWS+=("| $((${#ROWS[@]} + 1)) | $scenario | \`$expected\` | \`$actual\` | **$result** |")
}

body() { # phone service date time [name]
  jq -nc --arg phone "$1" --arg service "$2" --arg date "$3" --arg time "$4" --arg name "${5:-E2E Test Customer}" \
    '{service_id: $service, customer_name: $name, phone: $phone, email: "e2e@example.com", preferred_date: $date,
      preferred_time: $time, area: "Dubai Marina (e2e)", notes: "Live e2e test", conversation_id: "e2e-live"}'
}

cleanup() {
  req POST "$CRM/admin/fault" '{"mode":"ok"}' -H "X-Admin-Token: $CRM_ADMIN_TOKEN" >/dev/null
  req PUT "$GW/ops/services/plumbing" '{"available":true}' -H "Authorization: Bearer $OPS_TOKEN" >/dev/null
  rm -rf "$TMP"
}
trap cleanup EXIT

DATE=$(dubai_date 3)
START=$(now_utc)
fault '{"mode":"ok"}'

# 1. Successful submission
P1=$(random_phone)
B1=$(body "$P1" ac_repair "$DATE" 10:00)
gw POST /v1/service-requests "$B1"
ID1=$(field .request_id)
log "success: HTTP $STATUS $ID1"
check "Successful submission" "201 created delivered" "$STATUS $(field .status) $(field .delivery)"
check "Successful submission: CRM has the lead" "1 lead" "$(leads "$ID1") lead"

# 2. Incomplete data: no phone and a time in the past
gw POST /v1/service-requests "$(jq -nc --arg d "$(dubai_date -1)" '{service_id:"plumbing", customer_name:"E2E Test Customer", preferred_date:$d, preferred_time:"10:00"}')"
log "incomplete: HTTP $STATUS $(field '.message_for_customer')"
check "Incomplete data (missing phone + past date)" "422 invalid phone:required,preferred_date:in_the_past" \
  "$STATUS $(field .status) $(field '[.errors[] | "\(.field):\(.code)"] | join(",")')"
gw POST /v1/service-requests '{"service_id":"ac_repair"}' -H 'X-Response-Mode: tool'
check "Incomplete data in tool mode (HTTP 200, same envelope)" "200 invalid 4 errors" "$STATUS $(field .status) $(field '.errors | length') errors"

# 3. Repeated submission, also with the phone written differently
gw POST /v1/service-requests "$B1"
check "Repeated submission" "200 duplicate $ID1" "$STATUS $(field .status) $(field .request_id)"
gw POST /v1/service-requests "$(jq -c --arg p "$(local_format "$P1")" '.phone = $p' <<<"$B1")"
log "repeat with phone '$(local_format "$P1")': HTTP $STATUS $(field .request_id)"
check "Repeated submission, reformatted phone" "200 duplicate $ID1" "$STATUS $(field .status) $(field .request_id)"
check "Repeated submission: still one CRM lead" "1 lead" "$(leads "$ID1") lead"
gw POST /v1/service-requests "$B1" -H 'Idempotency-Key: e2e-'"$ID1"
gw POST /v1/service-requests "$(jq -c '.preferred_time = "15:00"' <<<"$B1")" -H 'Idempotency-Key: e2e-'"$ID1"
check "Idempotency-Key reused with another body" "409 conflict" "$STATUS $(field .status)"

# 4. External service down: queued, then delivered exactly once after it recovers
fault '{"mode":"down","ttl_seconds":120}'
gw POST /v1/service-requests "$(body "$(random_phone)" ac_service "$DATE" 11:00)"
ID4=$(field .request_id)
log "crm down: HTTP $STATUS $ID4 $(field .message_for_customer)"
check "CRM down: request saved and queued" "202 queued queued" "$STATUS $(field .status) $(field .delivery)"
check "CRM down: nothing in the CRM yet" "0 leads" "$(leads "$ID4") leads"
fault '{"mode":"ok"}'
drain
gw GET "/v1/service-requests/$ID4"
check "CRM back + drain: delivered" "delivered" "$(field .delivery)"
check "CRM back + drain: exactly one lead" "1 lead" "$(leads "$ID4") lead"

# 5. Slow CRM: the lead is written but the answer comes after the 4 s timeout (ambiguous outcome)
fault '{"mode":"slow","ttl_seconds":120}'
T0=$(date +%s)
gw POST /v1/service-requests "$(body "$(random_phone)" deep_cleaning "$DATE" 12:00)"
ID5=$(field .request_id)
log "slow crm: HTTP $STATUS $ID5 delivery=$(field .delivery) in $(($(date +%s) - T0)) s"
check "Slow CRM: answered within the inline budget" "201 created delivered" "$STATUS $(field .status) $(field .delivery)"
fault '{"mode":"ok"}'
sleep 8 # let the slow CRM response finish
drain
ops GET "/requests/$ID5"
log "slow crm attempts: $(jq -c '[.attempts[] | "\(.trigger):\(.kind):\(.outcome)"]' <<<"$BODY")"
check "Slow CRM: lookup by external_ref, no duplicate lead" "1 lead" "$(leads "$ID5") lead"

# 6. Unavailable service
ops PUT /services/plumbing '{"available":false,"reason":"no plumbers free today"}'
P6=$(random_phone)
gw POST /v1/service-requests "$(body "$P6" plumbing "$DATE" 13:00)"
log "paused: HTTP $STATUS $(field .message_for_customer)"
check "Unavailable service" "409 service_unavailable 4 alternatives" "$STATUS $(field .status) $(field '.alternatives | length') alternatives"
ops PUT /services/plumbing '{"available":true}'
gw POST /v1/service-requests "$(body "$P6" plumbing "$DATE" 13:00)"
log "resumed: HTTP $STATUS $(field .request_id)"
check "Service resumed: accepted again" "201 created" "$STATUS $(field .status)"

# 7. Ten identical requests in parallel
B7=$(body "$(random_phone)" electrical "$DATE" 14:00)
for i in $(seq 1 10); do
  curl -s -o "$TMP/p$i" -X POST "$GW/v1/service-requests" -H "Authorization: Bearer $GATEWAY_API_KEY" \
    -H 'Content-Type: application/json' --data "$B7" &
done
wait
SUMMARY=$(cat "$TMP"/p* | jq -s -r '"\(map(select(.status == "created")) | length) created, \(map(select(.status == "duplicate")) | length) duplicate, \(map(.request_id) | unique | length) id"')
ID7=$(cat "$TMP"/p* | jq -s -r '.[0].request_id')
log "parallel: $SUMMARY ($ID7)"
check "10 parallel identical requests" "1 created, 9 duplicate, 1 id" "$SUMMARY"
check "10 parallel identical requests: CRM leads" "1 lead" "$(leads "$ID7") lead"

# 8. Rate limited CRM: 429 with Retry-After is honoured
fault '{"mode":"rate_limited","ttl_seconds":60,"retry_after_seconds":300}'
gw POST /v1/service-requests "$(body "$(random_phone)" ac_service "$DATE" 15:00)"
ID8=$(field .request_id)
check "CRM 429: queued" "202 queued" "$STATUS $(field .status)"
ops GET "/requests/$ID8"
WAIT=$(jq -r '(.request.next_attempt_at | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) - now | floor' <<<"$BODY")
log "429: next attempt in ${WAIT}s"
check "CRM 429: next attempt not before Retry-After (300 s)" "true" "$([[ $WAIT -ge 290 ]] && echo true || echo "false (${WAIT}s)")"
fault '{"mode":"ok"}'
drain
check "CRM 429 then ok + drain: one lead" "1 lead" "$(leads "$ID8") lead"

# 9. Background retry by the cron trigger alone (no manual drain): the queued request syncs within ~2 minutes
if [[ "${E2E_SKIP_CRON:-0}" != "1" ]]; then
  fault '{"mode":"down","ttl_seconds":120}'
  gw POST /v1/service-requests "$(body "$(random_phone)" ac_repair "$DATE" 16:00)"
  ID9=$(field .request_id)
  log "cron: $ID9 queued ($STATUS), CRM back, waiting for the cron"
  fault '{"mode":"ok"}'
  DELIVERY=queued
  for _ in $(seq 1 30); do
    sleep 10
    gw GET "/v1/service-requests/$ID9"
    DELIVERY=$(field .delivery)
    [[ "$DELIVERY" == "delivered" ]] && break
  done
  ops GET "/requests/$ID9"
  log "cron: $ID9 $DELIVERY; attempts $(jq -c '[.attempts[] | "\(.trigger):\(.kind):\(.outcome)"]' <<<"$BODY")"
  check "Cron retry (no manual drain): delivered" "delivered by cron" "$DELIVERY by $(jq -r '.attempts[-1].trigger' <<<"$BODY")"
  check "Cron retry: exactly one lead" "1 lead" "$(leads "$ID9") lead"
fi

# 10. Auth and final state
STATUS=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$GW/v1/service-requests" -H 'Content-Type: application/json' --data "$B1")
check "No API key" "401" "$STATUS"
ops GET /summary
log "summary: $(jq -c '{requests, breaker: .breaker.state}' <<<"$BODY")"
check "Breaker closed at the end" "closed" "$(field .breaker.state)"

END=$(now_utc)
{
  echo "# Live end-to-end test report"
  echo
  echo "- Run: $START to $END (UTC)"
  echo "- Gateway: $GW"
  echo "- CRM sandbox: $CRM (board: $CRM/)"
  echo "- Code: commit $(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
  echo "- Result: **$PASSED passed, $FAILED failed**"
  echo
  echo "| # | Scenario | Expected | Actual | Result |"
  echo "|---|---|---|---|---|"
  printf '%s\n' "${ROWS[@]}"
  echo
  echo "## Run log"
  echo
  echo '```'
  printf '%s\n' "${LOG[@]}"
  echo '```'
} | tee ${REPORT:+"$REPORT"}

[[ $FAILED -eq 0 ]]
