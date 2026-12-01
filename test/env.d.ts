import type { D1Migration } from "@cloudflare/vitest-plugin";
import type { Env as GatewayEnv } from "../gateway/src/env";

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof import("../gateway/src/index");
    }
    interface Env extends GatewayEnv {
      CRM: Fetcher;
      /** The CRM worker's database, shared with the auxiliary worker so the setup can migrate it. */
      CRM_DB: D1Database;
      GATEWAY_MIGRATIONS: D1Migration[];
      CRM_MIGRATIONS: D1Migration[];
    }
  }
}
