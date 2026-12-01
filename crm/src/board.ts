import type { FaultState } from "./fault";
import { escapeHtml, maskPhone } from "./util";

interface BoardLead {
  id: string;
  external_ref: string | null;
  service_code: string;
  contact_phone: string;
  requested_start: string;
  area: string | null;
  created_at: string;
}

const dubai = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Dubai",
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});

function formatDubai(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : dubai.format(date);
}

/** Public read-only board so a reviewer can watch leads arrive. Phones are masked. */
export function renderBoard(leads: BoardLead[], fault: FaultState): string {
  const rows = leads
    .map(
      (l) => `<tr>
        <td>${escapeHtml(formatDubai(l.created_at))}</td>
        <td><code>${escapeHtml(l.external_ref ?? "-")}</code></td>
        <td>${escapeHtml(l.service_code)}</td>
        <td>${escapeHtml(formatDubai(l.requested_start))}</td>
        <td>${escapeHtml(maskPhone(l.contact_phone))}</td>
        <td>${escapeHtml(l.area ?? "")}</td>
        <td><code>${escapeHtml(l.id)}</code></td>
      </tr>`,
    )
    .join("");
  const faultNote =
    fault.mode === "ok"
      ? `<span class="pill ok">fault mode: ok</span>`
      : `<span class="pill bad">fault mode: ${escapeHtml(fault.mode)}</span>
         <span class="muted">reverts at ${escapeHtml(fault.expires_at ? formatDubai(fault.expires_at) : "-")}</span>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="10">
<title>Palmline CRM sandbox</title>
<style>
  :root { color-scheme: light; --fg: #1d2430; --muted: #687385; --line: #e3e7ee; --bg: #f7f8fa; }
  body { margin: 0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--fg); background: var(--bg); }
  main { max-width: 1100px; margin: 0 auto; padding: 24px 16px 48px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  p { margin: 0 0 16px; color: var(--muted); }
  .bar { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; margin-bottom: 16px; }
  .pill { padding: 2px 10px; border-radius: 999px; font-size: 13px; font-weight: 600; }
  .ok { background: #e6f6ec; color: #17693a; }
  .bad { background: #fdecea; color: #a4261b; }
  .muted { color: var(--muted); font-size: 13px; }
  .wrap { overflow-x: auto; background: #fff; border: 1px solid var(--line); border-radius: 10px; }
  table { border-collapse: collapse; width: 100%; min-width: 760px; }
  th, td { text-align: left; padding: 9px 12px; border-bottom: 1px solid var(--line); white-space: nowrap; }
  th { font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); background: #fbfcfd; }
  tr:last-child td { border-bottom: 0; }
  code { font: 13px ui-monospace, SFMono-Regular, Menlo, monospace; }
  .empty { padding: 24px; color: var(--muted); }
</style>
</head>
<body>
<main>
  <h1>Palmline CRM sandbox</h1>
  <p>Test double of the customer's CRM. Last 50 leads, newest first. Times are Dubai time. The page refreshes every 10 seconds.</p>
  <div class="bar">${faultNote}<span class="muted">${leads.length} shown</span></div>
  <div class="wrap">
  ${
    leads.length === 0
      ? `<div class="empty">No leads yet.</div>`
      : `<table>
    <thead><tr><th>Received</th><th>External ref</th><th>Service</th><th>Requested visit</th><th>Phone</th><th>Area</th><th>Lead id</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`
  }
  </div>
</main>
</body>
</html>`;
}
