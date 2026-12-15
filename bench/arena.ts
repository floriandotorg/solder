import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { compile } from "../src/compiler";
import { game } from "../src/game";
import { differentialTest, type Rules } from "../src/interp/harness";
import type { Level } from "../src/level";

const scores = z.record(z.string(), z.object({ hash: z.string(), lines: z.number().int().positive() }));
const args = process.argv.slice(2);
const record = args.includes("--record");
const level: Level = args.includes("--O1") ? 1 : 2;
const rules: Rules = level === 2 ? "game" : "strict";
const load = (path: string) => scores.parse(JSON.parse(readFileSync(path, "utf8")));
const versions = ["--legacy", "--v2", "--v3", "--v4", "--v5", "--v6", "--v7"];
const version = args.includes("--examples") ? 0 : versions.findIndex((flag) => args.includes(flag)) + 1 || versions.length + 1;
const suite = version ? `v${version}` : "examples";
const baselinePath = version === 1 ? "bench/baseline.json" : `bench/baseline-${suite}.json`;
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
const history = option("--history");
if (history && (record || option("--save") || option("--compare"))) {
  throw new Error("Use --history separately from --save, --compare and --record");
}
const rounds = history ? join(history, level === 2 ? suite : `${suite}-O${level}`) : undefined;
if (rounds) {
  mkdirSync(rounds, { recursive: true });
}
const latest = rounds ? readdirSync(rounds).filter((file) => /^[1-9]\d*\.json$/.test(file))
  .reduce((n, file) => Math.max(n, parseInt(file, 10)), 0) : 0;
const compare = rounds && latest ? join(rounds, `${latest}.json`) : option("--compare");
const save = rounds ? join(rounds, `${latest + 1}.json`) : option("--save");
const start = version === 4 && !record ? load("bench/baseline-8a4b7ee.json") : undefined;
const previous = compare ? load(compare) : start ?? (rounds ? baseline : undefined);
const current: z.infer<typeof scores> = {};
const directories = version === 0 ? ["examples"] : ["bench/arena", "bench/programs", "bench/controllers", "bench/workloads", "bench/sequences", "bench/stress", "bench/profiles", "bench/curves", "examples"].slice(0, version + 1);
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
const profiles = { before: 0, after: 0 };
const curves = { before: 0, after: 0 };
const examples = { before: 0, after: 0 };
const sequences = { before: 0, after: 0 };
const report = (name: string, { before, after }: typeof original) => {
  const saved = before - after;
  console.log(`${name} ${before} -> ${after} lines, saved ${saved} (${(100 * saved / before).toFixed(2)}%)`);
};
const validate = (path: string, source: string, code: string) => {
  const assembly = code.split("\n");
  const lines = assembly.length;
  const limits = game.limits;
  const profile = path.startsWith("bench/profiles/");
  const large = profile || path.startsWith("bench/stress/");
  const overflow = lines > limits.lines || code.length > limits.fileSize || assembly.some((line) => line.length > limits.lineLength);
  if (!code || (overflow && !(record && (version === 5 && large || profile)))) {
    throw new Error(`${path} exceeds IC10 limits or is empty`);
  }
  for (let n = 0; n <= 4; ++n) {
    const seed = n * 104729;
    const failure = differentialTest(source, code, large ? 1100 : 600, seed, n === 0 ? "cold" : true, false, rules);
    if (failure) {
      throw new Error(`${path} seed ${seed} tick ${failure.tick}\nexpected ${failure.expected}\nactual ${failure.actual}\n${code}`);
    }
  }
  for (const seed of [15485863, 32452843]) {
    const failure = differentialTest(source, code, large ? 1100 : 600, seed, true, true, rules);
    if (failure) {
      throw new Error(`${path} seed ${seed} with NaN and infinite readings, tick ${failure.tick}\nexpected ${failure.expected}\nactual ${failure.actual}\n${code}`);
    }
  }
  return { lines, overflow, profile, large };
};
const inputs = new Map<string, string>();
console.log("program                    before  now saved");
for (const path of programs) {
  const source = readFileSync(path, "utf8");
  const hash = createHash("sha256").update(source).digest("hex");
  if ([baseline, start, previous].some((snapshot) => snapshot && snapshot[path]?.hash !== hash)) {
    throw new Error(`Baseline mismatch for ${path}`);
  }
  const { code } = compile(source, { level });
  const { lines, overflow, profile, large } = validate(path, source, code);
  inputs.set(path, source);
  current[path] = { hash, lines };
  const old = previous?.[path]?.lines ?? baseline?.[path]?.lines ?? lines;
  const historical = baseline?.[path]?.lines ?? lines;
  const group = path.startsWith("examples/") ? examples : path.startsWith("bench/curves/") ? curves : profile ? profiles : large ? stress : path.startsWith("bench/sequences/") ? sequences : original;
  group.before += historical;
  group.after += lines;
  const name = path.replace(/^bench\//, "").slice(0, -7);
  console.log(`${name.padEnd(26)} ${String(old).padStart(6)} ${String(lines).padStart(4)} ${String(old - lines).padStart(5)} ${overflow ? "overflow (simulation only)" : "ok"}`);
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
const prior = { before: existing.before + stress.before, after: existing.after + stress.after };
if (version >= 6) {
  report("Original 57", prior);
  report("Profiles", profiles);
}
const original62 = { before: prior.before + profiles.before, after: prior.after + profiles.after };
if (version >= 7) {
  report("Original 62", original62);
  report("Curves", curves);
}
const original66 = { before: original62.before + curves.before, after: original62.after + curves.after };
if (version >= 8) {
  report("Original 66", original66);
  report("Examples", examples);
}
const before = original66.before + examples.before;
const after = original66.after + examples.after;
report(`Total at O${level}`, { before, after });
const total = (snapshot: z.infer<typeof scores>) => Object.values(snapshot).reduce((sum, item) => sum + item.lines, 0);
if (start) {
  report("Since 8a4b7ee", { before: total(start), after });
}
if (previous) {
  report(rounds ? `Iteration ${latest + 1}` : "Iteration", { before: total(previous), after });
}
if (save) {
  writeFileSync(save, JSON.stringify(current, null, 2) + "\n", { flag: "wx" });
  console.log(`Validated snapshot saved to ${save}`);
}
const caps = level === 2 ? { original62: 782, original66: 838, total: 994 } : { original62: 821, original66: 877, total: 1046 };
const exceeded = version === 0 ? after > 176 : version >= 7 ? original62.after > caps.original62 || original66.after > caps.original66 || after > caps.total : version >= 4
  ? existing.after > 608 || (version >= 5 && after * 20 > before) || (version >= 6 && prior.after > 739)
  : after * 10 > before * 7;
if (record) {
  writeFileSync(baselinePath, JSON.stringify(current, null, 2) + "\n", { flag: "wx" });
} else if (exceeded) {
  console.error("Arena size limit exceeded");
  process.exitCode = 1;
}

if (args.includes("--sweep") && !record) {
  const best = new Map(Object.entries(current).map(([path, score]) => [path, score.lines]));
  let score = after;
  for (const search of [{ width: 2, patience: 2 }, { width: 12, patience: 5 }]) {
    const before = score;
    for (const [path, source] of inputs) {
      const { code } = compile(source, { search, level });
      const lines = code.split("\n").length;
      const prior = best.get(path);
      if (prior === undefined || lines >= prior) {
        continue;
      }
      validate(path, source, code);
      best.set(path, lines);
      score -= prior - lines;
      report(path, { before: prior, after: lines });
      if (args.includes("--show")) {
        console.log(code);
      }
    }
    report(`Search width ${search.width}, patience ${search.patience}`, { before, after: score });
  }
}
