#!/usr/bin/env bash
# Deploys both workers: remote D1 migrations first, then the CRM, then the gateway.
# Secrets are pushed separately with scripts/secrets.sh (first deploy: run it after this script).
set -euo pipefail
cd "$(dirname "$0")/.."

npx wrangler d1 migrations apply palmline-crm-db --remote -c crm/wrangler.jsonc
npx wrangler d1 migrations apply palmline-gateway-db --remote -c gateway/wrangler.jsonc
npx wrangler deploy -c crm/wrangler.jsonc
npx wrangler deploy -c gateway/wrangler.jsonc
