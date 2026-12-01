import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { build } from "esbuild";
import { defineConfig } from "vitest/config";

/**
 * Tests run inside workerd with real D1 (SQLite). The gateway is the worker under test; the real mock CRM
 * worker runs next to it as an auxiliary worker, bound to the gateway as the CRM service, so every test
 * goes through the actual HTTP contract between the two instead of a mocked fetch.
 */
export default defineConfig(async () => {
  // Auxiliary workers need plain JS, so bundle the CRM the same way wrangler would.
  await build({
    entryPoints: ["crm/src/index.ts"],
    outfile: ".test-build/crm.js",
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    conditions: ["workerd", "worker", "browser"],
    logLevel: "warning",
  });
  const [gatewayMigrations, crmMigrations] = await Promise.all([
    readD1Migrations("gateway/migrations"),
    readD1Migrations("crm/migrations"),
  ]);

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./gateway/wrangler.jsonc" },
        miniflare: {
          bindings: {
            GATEWAY_API_KEY: "test-gateway-key",
            OPS_TOKEN: "test-ops-token",
            CRM_API_KEY: "test-crm-key",
            CRM_BASE_URL: "http://palmline-crm.test",
            // Short timings so failure paths run in seconds, not minutes.
            CRM_TIMEOUT_MS: "700",
            INLINE_BUDGET_MS: "2500",
            BREAKER_OPEN_MS: "1500",
            GATEWAY_MIGRATIONS: gatewayMigrations,
            CRM_MIGRATIONS: crmMigrations,
          },
          d1Databases: { DB: "gateway-db", CRM_DB: "crm-db" },
          serviceBindings: { CRM: "palmline-crm" },
          workers: [
            {
              name: "palmline-crm",
              modules: true,
              scriptPath: ".test-build/crm.js",
              compatibilityDate: "2026-11-01",
              d1Databases: { DB: "crm-db" },
              bindings: { CRM_API_KEY: "test-crm-key", ADMIN_TOKEN: "test-admin-token" },
            },
          ],
        },
      }),
    ],
    test: {
      // The eval harness has its own Node config (evals/vitest.config.ts).
      include: ["test/**/*.test.ts"],
      setupFiles: ["./test/setup.ts"],
      // Fault mode, breaker and service availability are shared state: run files one at a time.
      fileParallelism: false,
      // Structured log lines are only shown for failing tests.
      silent: "passed-only" as const,
      testTimeout: 30_000,
      hookTimeout: 30_000,
    },
  };
});
