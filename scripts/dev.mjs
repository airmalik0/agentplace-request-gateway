// One command for local development: applies local D1 migrations, then runs the mock CRM on :8788 and the
// gateway on :8787 (cron enabled via /__scheduled). The gateway reaches the CRM over HTTP, as in production.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync } from "node:fs";

const ip = process.env.DEV_IP ?? "127.0.0.1"; // docker compose sets 0.0.0.0
const wrangler = (args, opts = {}) => spawn("npx", ["wrangler", ...args], { stdio: "inherit", ...opts });

for (const dir of ["gateway", "crm"]) {
  if (!existsSync(`${dir}/.dev.vars`)) {
    copyFileSync(`${dir}/.dev.vars.example`, `${dir}/.dev.vars`);
    console.log(`created ${dir}/.dev.vars from the example`);
  }
}

for (const [db, dir] of [
  ["palmline-crm-db", "crm"],
  ["palmline-gateway-db", "gateway"],
]) {
  const r = spawnSync(
    "npx",
    ["wrangler", "d1", "migrations", "apply", db, "--local", "-c", `${dir}/wrangler.jsonc`],
    {
      stdio: "inherit",
      env: { ...process.env, CI: "1" },
    },
  );
  if (r.status !== 0) process.exit(r.status ?? 1);
}

const children = [
  wrangler(["dev", "-c", "crm/wrangler.jsonc", "--port", "8788", "--ip", ip, "--inspector-port", "9230"]),
  wrangler([
    "dev",
    "-c",
    "gateway/wrangler.jsonc",
    "--port",
    "8787",
    "--ip",
    ip,
    "--test-scheduled",
    "--inspector-port",
    "9229",
  ]),
];

let stopping = false;
const stop = (code = 0) => {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
  setTimeout(() => process.exit(code), 500);
};
for (const child of children) child.on("exit", (code) => stop(code ?? 0));
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

console.log(
  `\n  gateway: http://localhost:8787   (Authorization: Bearer dev-gateway-key)\n  crm:     http://localhost:8788   (board at /)\n`,
);
