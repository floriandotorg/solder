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
const version = args.includes("--legacy") ? 1 : args.includes("--v2") ? 2 : args.includes("--v3") ? 3 : 4;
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
const directories = ["bench/arena", "bench/programs"];
if (version >= 2) {
  directories.push("bench/controllers");
}
if (version >= 3) {
  directories.push("bench/workloads");
}
if (version >= 4) {
  directories.push("bench/sequences");
}
const programs = directories.flatMap((dir) =>
  readdirSync(dir).filter((file) => file.endsWith(".solder")).sort().map((file) => `${dir}/${file}`),
);
for (const snapshot of [baseline, start, previous]) {
  if (snapshot && Object.keys(snapshot).length !== programs.length) {
    throw new Error("Arena program count changed");
  }
}

const original = { before: 0, after: 0 };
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
  if (!code || lines > limits.lines || code.length > limits.fileSize || assembly.some((line) => line.length > limits.lineLength)) {
    throw new Error(`${path} exceeds IC10 limits or is empty`);
  }
  for (let n = 1; n <= 4; ++n) {
    const seed = n * 104729;
    const failure = differentialTest(source, code, 600, seed, true);
    if (failure) {
      throw new Error(`${path} seed ${seed} tick ${failure.tick}\nexpected ${failure.expected}\nactual ${failure.actual}\n${code}`);
    }
  }
  current[path] = { hash, lines };
  const old = previous?.[path]?.lines ?? baseline?.[path]?.lines ?? lines;
  const historical = baseline?.[path]?.lines ?? lines;
  const group = path.startsWith("bench/sequences/") ? sequences : original;
  group.before += historical;
  group.after += lines;
  const name = path.split("/").at(-1)?.replace(".solder", "") ?? path;
  console.log(`${name.padEnd(16)} ${String(old).padStart(6)} ${String(lines).padStart(4)} ${String(old - lines).padStart(5)} ok`);
  if (args.includes("--show")) {
    console.log(code);
  }
}
if (version >= 4) {
  report("Previous programs", original);
  report("Sequences", sequences);
}
const before = original.before + sequences.before;
const after = original.after + sequences.after;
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
if (record) {
  writeFileSync(baselinePath, JSON.stringify(current, null, 2) + "\n", { flag: "wx" });
} else if (version === 4 ? after > 608 : after * 10 > before * 7) {
  console.error("Arena size limit exceeded");
  process.exitCode = 1;
}
