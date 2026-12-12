import { readFileSync } from "node:fs";
import { differentialIr } from "../src/interp/harness";
import { formatFunc, type Func } from "../src/ir/ir";
import { parse } from "../src/lang/parser";
import { lowerProgram } from "../src/lower/lower";
import { splitConditions, threadKnownBranches } from "../src/opt/conditions";
import { commonSubexpressions } from "../src/opt/cse";
import { eliminateDeadCode } from "../src/opt/dce";
import { booleanVars, foldConstants } from "../src/opt/fold";
import { rebaseCompares, sinkYields } from "../src/opt/ifconvert";
import { simplifyCfg } from "../src/opt/simplify";
import { superoptimizeFinite } from "../src/opt/superopt";

const file = process.argv[2] ?? "";
const source = readFileSync(file, "utf8");
const func = lowerProgram(parse(source)).func;
const passes: [string, (f: Func) => boolean][] = [
  ["simplifyCfg", simplifyCfg],
  ["foldConstants", foldConstants],
  ["cse", commonSubexpressions],
  ["dce", eliminateDeadCode],
  ["splitConditions", (f) => splitConditions(f, booleanVars(f))],
  ["threadKnownBranches", (f) => threadKnownBranches(f, booleanVars(f))],
  ["sinkYields", sinkYields],
  ["rebaseCompares", rebaseCompares],
  ["superoptimizeFinite", superoptimizeFinite],
];
const ok = (): boolean => [1, 2, 3, 4, 5, 6].every((seed) => !differentialIr(source, func, 300, seed * 7919));
for (let round = 0; round < 30; ++round) {
  let any = false;
  for (const [name, pass] of passes) {
    const before = formatFunc(func);
    if (!pass(func)) {
      continue;
    }
    any = true;
    if (!ok()) {
      console.log(`pass ${name} (round ${round}) broke the program\n--- before\n${before}\n--- after\n${formatFunc(func)}`);
      process.exit(1);
    }
  }
  if (!any) {
    break;
  }
}
console.log("all passes preserved semantics");
