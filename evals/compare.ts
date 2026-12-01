/**
 * Before/after comparison of two eval runs.
 *   npm run evals:compare -- v1 v2   ->  prints and writes evals/results/compare-v1-v2.md
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderCompareMd, type Summary } from "./src/report.ts";

const [a, b] = process.argv.slice(2);
if (!a || !b) throw new Error("usage: npm run evals:compare -- <label-before> <label-after>");
const results = join(dirname(fileURLToPath(import.meta.url)), "results");
const load = (label: string) =>
  JSON.parse(readFileSync(join(results, label, "summary.json"), "utf8")) as Summary;
const md = renderCompareMd(load(a), load(b));
writeFileSync(join(results, `compare-${a}-${b}.md`), md);
console.log(md);
