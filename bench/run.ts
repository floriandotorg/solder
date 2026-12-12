import { existsSync, readdirSync, readFileSync } from "node:fs";
import { compile } from "../src/compiler";
import { differentialTest } from "../src/interp/harness";

const dir = "bench/programs";
const show = process.argv.includes("--show");
const only = process.argv.slice(2).filter((a) => !a.startsWith("--"));
let total = 0;
let referenceTotal = 0;
const rows: string[] = [];
for (const file of readdirSync(dir).filter((f) => f.endsWith(".solder")).sort()) {
  const name = file.replace(/\.solder$/, "");
  if (only.length > 0 && !only.includes(name)) {
    continue;
  }
  const source = readFileSync(`${dir}/${file}`, "utf8");
  const started = performance.now();
  const { code, lines } = compile(source);
  const ms = performance.now() - started;
  const failures = [1, 2, 3, 4].map((seed) => differentialTest(source, code, 600, seed * 104729)).filter(Boolean);
  const referencePath = `bench/reference/${name}.ic10`;
  const reference = existsSync(referencePath) ? readFileSync(referencePath, "utf8").trim() : undefined;
  const referenceLines = reference?.split("\n").length;
  const referenceOk = reference ? [1, 2, 3, 4].every((seed) => !differentialTest(source, reference, 600, seed * 104729)) : undefined;
  total += lines;
  referenceTotal += referenceLines ?? lines;
  rows.push(
    `${name.padEnd(14)} ${String(lines).padStart(4)} ${referenceLines === undefined ? "   -" : String(referenceLines).padStart(4)}${referenceOk === false ? "!" : " "} ${failures.length === 0 ? "ok " : "BAD"} ${ms.toFixed(0).padStart(5)}ms`,
  );
  if (show) {
    rows.push(code.split("\n").map((l, n) => `   ${String(n).padStart(3)}: ${l}`).join("\n"));
  }
  if (failures[0]) {
    rows.push(`   divergence at tick ${failures[0].tick}\n   expected ${failures[0].expected}\n   actual   ${failures[0].actual}`);
  }
}
console.log(`${"program".padEnd(14)} ${"ours".padStart(4)} ${"ref".padStart(4)}  equiv`);
console.log(rows.join("\n"));
console.log(`${"TOTAL".padEnd(14)} ${String(total).padStart(4)} ${String(referenceTotal).padStart(4)}`);
