#!/usr/bin/env bash
# Creates the four shared secrets once in the macOS keychain (random, 256 bit) and pushes them to Cloudflare.
# Values are never printed. Re-run after rotating a value in the keychain (see docs/runbook.md).
#
#   keychain service / account        Cloudflare secret
#   palmline-gateway / api-key        palmline-gateway: GATEWAY_API_KEY (the Agentplace tool sends it)
#   palmline-gateway / ops-token      palmline-gateway: OPS_TOKEN
#   palmline-crm     / api-key        palmline-crm: CRM_API_KEY  and  palmline-gateway: CRM_API_KEY
#   palmline-crm     / admin-token    palmline-crm: ADMIN_TOKEN
set -euo pipefail
cd "$(dirname "$0")/.."

ensure() {
  local service=$1 account=$2
  if ! security find-generic-password -s "$service" -a "$account" >/dev/null 2>&1; then
    security add-generic-password -s "$service" -a "$account" -w "$(openssl rand -hex 32)" -U
    echo "created keychain item $service/$account"
  fi
}

push() {
  local config=$1 name=$2 service=$3 account=$4 value
  value=$(security find-generic-password -s "$service" -a "$account" -w)
  printf '%s' "$value" | npx wrangler secret put "$name" -c "$config" >/dev/null
  echo "pushed $name to $(basename "$(dirname "$config")")"
}

ensure palmline-gateway api-key
ensure palmline-gateway ops-token
ensure palmline-crm api-key
ensure palmline-crm admin-token

push crm/wrangler.jsonc CRM_API_KEY palmline-crm api-key
push crm/wrangler.jsonc ADMIN_TOKEN palmline-crm admin-token
push gateway/wrangler.jsonc GATEWAY_API_KEY palmline-gateway api-key
push gateway/wrangler.jsonc OPS_TOKEN palmline-gateway ops-token
push gateway/wrangler.jsonc CRM_API_KEY palmline-crm api-key
