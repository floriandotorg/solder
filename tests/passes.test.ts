import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { differentialIr } from "../src/interp/harness";
import { cloneFunc } from "../src/ir/clone";
import type { Func } from "../src/ir/ir";
import { parse } from "../src/lang/parser";
import { lowerProgram } from "../src/lower/lower";
import { reuseBranchConditions, splitConditions, threadKnownBranches } from "../src/opt/conditions";
import { commonSubexpressions } from "../src/opt/cse";
import { eliminateDeadCode } from "../src/opt/dce";
import { booleanVars, foldConstants } from "../src/opt/fold";
import { rebaseCompares, sinkYields } from "../src/opt/ifconvert";
import { simplifyCfg } from "../src/opt/simplify";
import { superoptimizeFinite } from "../src/opt/superopt";
import { optimizeIr, transformations } from "../src/search";

const passes: [string, (f: Func) => boolean][] = [
  ["simplifyCfg", simplifyCfg],
  ["foldConstants", foldConstants],
  ["cse", commonSubexpressions],
  ["dce", eliminateDeadCode],
  ["splitConditions", (f) => splitConditions(f, booleanVars(f))],
  ["threadKnownBranches", (f) => threadKnownBranches(f, booleanVars(f))],
  ["reuseBranchConditions", (f) => reuseBranchConditions(f, booleanVars(f))],
  ["sinkYields", sinkYields],
  ["rebaseCompares", rebaseCompares],
  ["superoptimizeFinite", superoptimizeFinite],
];

const files = ["examples", "bench/programs"].flatMap((dir) => readdirSync(dir).filter((f) => f.endsWith(".solder")).map((f) => `${dir}/${f}`));

const equivalent = (source: string, func: Func): string | undefined => {
  for (let seed = 1; seed <= 3; ++seed) {
    const d = differentialIr(source, func, 250, seed * 15485863);
    if (d) {
      return `tick ${d.tick}`;
    }
  }
  return undefined;
};

for (const file of files) {
  test(`every optimization pass preserves ${file}`, () => {
    const source = readFileSync(file, "utf8");
    const func = lowerProgram(parse(source)).func;
    for (let round = 0; round < 20; ++round) {
      let any = false;
      for (const [name, pass] of passes) {
        if (pass(func)) {
          any = true;
          expect(`${name}: ${equivalent(source, func) ?? "ok"}`).toBe(`${name}: ok`);
        }
      }
      if (!any) {
        break;
      }
    }
  });

  test(`every search transformation preserves ${file}`, () => {
    const source = readFileSync(file, "utf8");
    const lowered = lowerProgram(parse(source));
    optimizeIr(lowered.func);
    const policy = { unsafeDevices: lowered.presenceChecked };
    transformations(lowered.func, policy).forEach((transform, n) => {
      const candidate = cloneFunc(lowered.func);
      if (transform(candidate)) {
        optimizeIr(candidate);
        expect(`transformation ${n}: ${equivalent(source, candidate) ?? "ok"}`).toBe(`transformation ${n}: ok`);
      }
    });
  });
}
