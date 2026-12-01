import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach } from "vitest";
import { resetState } from "./helpers";

// Real migrations, applied to real (local) D1. applyD1Migrations is idempotent.
await applyD1Migrations(env.DB, env.GATEWAY_MIGRATIONS);
await applyD1Migrations(env.CRM_DB, env.CRM_MIGRATIONS);

beforeEach(resetState);
