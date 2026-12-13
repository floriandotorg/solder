import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { compile } from "../src/compiler";
import { game } from "../src/game";
import { differentialTest } from "../src/interp/harness";

const scores = z.record(z.string(), z.object({ hash: z.string(), lines: z.number().int().positive() }));
const args = process.argv.slice(2);
const record = args.includes("--record");
const load = (path: string) => scores.parse(JSON.parse(readFileSync(path, "utf8")));
const versions = ["--legacy", "--v2", "--v3", "--v4"];
const version = versions.findIndex((flag) => args.includes(flag)) + 1 || versions.length + 1;
const baselinePath = version === 1 ? "bench/baseline.json" : `bench/baseline-v${version}.json`;
const baseline = record ? undefined : load(baselinePath);
const option = (name: string) => {
  const index = args.indexOf(name);
  if (index < 0) {
    return undefined;
  }
  const value = args[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`Missing path for ${name}`);
  }
  return value;
};
const compare = option("--compare");
const save = option("--save");
const start = version === 4 && !record ? load("bench/baseline-8a4b7ee.json") : undefined;
const previous = compare ? load(compare) : start;
const current: z.infer<typeof scores> = {};
const directories = ["bench/arena", "bench/programs", "bench/controllers", "bench/workloads", "bench/sequences", "bench/stress"].slice(0, version + 1);
const programs = directories.flatMap((dir) =>
  readdirSync(dir).filter((file) => file.endsWith(".solder")).sort().map((file) => `${dir}/${file}`),
);
for (const snapshot of [baseline, start, previous]) {
  if (snapshot && Object.keys(snapshot).length !== programs.length) {
    throw new Error("Arena program count changed");
  }
}

const original = { before: 0, after: 0 };
const stress = { before: 0, after: 0 };
const sequences = { before: 0, after: 0 };
const report = (name: string, { before, after }: typeof original) => {
  const saved = before - after;
  console.log(`${name} ${before} -> ${after} lines, saved ${saved} (${(100 * saved / before).toFixed(2)}%)`);
};
console.log("program          before  now saved");
for (const path of programs) {
  const source = readFileSync(path, "utf8");
  const hash = createHash("sha256").update(source).digest("hex");
  if ([baseline, start, previous].some((snapshot) => snapshot && snapshot[path]?.hash !== hash)) {
    throw new Error(`Baseline mismatch for ${path}`);
  }
  const { code } = compile(source);
  const assembly = code.split("\n");
  const lines = assembly.length;
  const limits = game.limits;
  const large = path.startsWith("bench/stress/");
  const overflow = lines > limits.lines || code.length > limits.fileSize || assembly.some((line) => line.length > limits.lineLength);
  if (!code || (overflow && !(record && large))) {
    throw new Error(`${path} exceeds IC10 limits or is empty`);
  }
  for (let n = 1; n <= 4; ++n) {
    const seed = n * 104729;
    const failure = differentialTest(source, code, large ? 1100 : 600, seed, true);
    if (failure) {
      throw new Error(`${path} seed ${seed} tick ${failure.tick}\nexpected ${failure.expected}\nactual ${failure.actual}\n${code}`);
    }
  }
  current[path] = { hash, lines };
  const old = previous?.[path]?.lines ?? baseline?.[path]?.lines ?? lines;
  const historical = baseline?.[path]?.lines ?? lines;
  const group = large ? stress : path.startsWith("bench/sequences/") ? sequences : original;
  group.before += historical;
  group.after += lines;
  const name = path.split("/").at(-1)?.replace(".solder", "") ?? path;
  console.log(`${name.padEnd(16)} ${String(old).padStart(6)} ${String(lines).padStart(4)} ${String(old - lines).padStart(5)} ${overflow ? "overflow (simulation only)" : "ok"}`);
  if (args.includes("--show")) {
    console.log(code);
  }
}
if (version >= 4) {
  report("Previous programs", original);
  report("Sequences", sequences);
}
const existing = { before: original.before + sequences.before, after: original.after + sequences.after };
if (version >= 5) {
  report("Original 52", existing);
  report("Stress", stress);
}
const before = existing.before + stress.before;
const after = existing.after + stress.after;
report("Total", { before, after });
const total = (snapshot: z.infer<typeof scores>) => Object.values(snapshot).reduce((sum, item) => sum + item.lines, 0);
if (start) {
  report("Since 8a4b7ee", { before: total(start), after });
}
if (previous) {
  report("Iteration", { before: total(previous), after });
}
if (save) {
  writeFileSync(save, JSON.stringify(current, null, 2) + "\n", { flag: "wx" });
}
const exceeded = version >= 4
  ? existing.after > 608 || (version === 5 && after * 20 > before)
  : after * 10 > before * 7;
if (record) {
  writeFileSync(baselinePath, JSON.stringify(current, null, 2) + "\n", { flag: "wx" });
} else if (exceeded) {
  console.error("Arena size limit exceeded");
  process.exitCode = 1;
}
