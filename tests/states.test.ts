import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { generate } from "../src/backend/generate";
import { compile } from "../src/compiler";
import { differentialIr, differentialTest } from "../src/interp/harness";
import { formatFunc, type Func } from "../src/ir/ir";
import { parse } from "../src/lang/parser";
import { lowerProgram } from "../src/lower/lower";
import { advanceCyclicStates } from "../src/opt/states";
import { optimizeIr } from "../src/search";

const ADVANCE = /^(add|xor) \S+ \S+ rr\d+$/m;
const BRANCH = /^b[a-z]+ /m;

const optimized = (source: string): Func => {
  const { func } = lowerProgram(parse(source));
  optimizeIr(func);
  return func;
};

const agrees = (source: string, code: string, level: 1 | 2 = 1): void => {
  for (let seed = 1; seed <= 6; ++seed) {
    expect(differentialTest(source, code, 500, seed * 7919, seed > 1, seed % 3 === 0, level === 2 ? "game" : "strict")).toBeUndefined();
  }
};

const branchFree = (source: string): string => {
  const func = optimized(source);
  expect(advanceCyclicStates(func)).toBe(true);
  expect(formatFunc(func)).toContain(" = pick ");
  for (let seed = 1; seed <= 4; ++seed) {
    expect(differentialIr(source, func, 500, seed * 104729)).toBeUndefined();
  }
  const code = generate(func).lines.join("\n");
  expect(code).toMatch(ADVANCE);
  expect(code).not.toMatch(BRANCH);
  agrees(source, code);
  return code;
};

const machine = (arms: string, stages = "Wait, Fill, Rest"): string => `enum Stage { ${stages} }
device tank: GasSensor at d0
device pump: VolumePump at d1
device lamp: WallLight at d2
device dial: LogicSwitch at d3
fn show(stage: Stage, age: num) {
  pump.On <- stage == Fill
  lamp.On <- stage == Rest
  yield
  main(stage, age)
}
fn main(stage: Stage = Wait, age: num = 0) {
  let p = tank.Pressure
  match stage {
${arms}
  }
}`;

const cycle = machine(`    Wait => if p < 50 { show(Fill, 0) } else { show(Wait, age) },
    Fill => if p > 200 or age > 30 { show(Rest, 0) } else { show(Fill, age + 1) },
    Rest => if age > 8 { show(Wait, 0) } else { show(Rest, age + 1) },`);

test("a three state cycle advances through a register table instead of branching", () => {
  branchFree(cycle);
  const { code, encoding } = compile(cycle, { effort: 30 });
  expect([...(encoding.get("Stage") ?? [])]).toEqual([["Wait", 0], ["Fill", 1], ["Rest", 2]]);
  expect(code).toMatch(ADVANCE);
  expect(code).toMatch(/^mod \S+ \S+ 3$/m);
  expect(code).not.toMatch(BRANCH);
  expect(code.split("\n").length).toBeLessThanOrEqual(16);
  agrees(cycle, code);
}, 120000);

test("the enum codes follow the cycle even when the declaration does not", () => {
  const source = machine(`    Wait => if p < 50 { show(Fill, 0) } else { show(Wait, age) },
    Fill => if p > 200 or age > 30 { show(Rest, 0) } else { show(Fill, age + 1) },
    Rest => if age > 8 { show(Wait, 0) } else { show(Rest, age + 1) },`, "Wait, Rest, Fill");
  const { code, encoding } = compile(source);
  const codes = encoding.get("Stage") ?? new Map<string, number>();
  const step = (from: string, to: string): boolean => ((codes.get(from) ?? NaN) + 1) % 3 === codes.get(to);
  expect(step("Wait", "Fill") && step("Fill", "Rest") && step("Rest", "Wait")).toBe(true);
  expect(code).toMatch(ADVANCE);
  expect(code.split("\n").length).toBeLessThanOrEqual(16);
  agrees(source, code);
}, 120000);

test("a cycle whose loop starts with the pause and the writes is recognized too", () => {
  const source = `enum Stage { Wait, Fill, Rest }
device tank: GasSensor at d0
device pump: VolumePump at d1
device lamp: WallLight at d2
fn main(stage: Stage = Wait, age: num = 0) {
  pump.On <- stage == Fill
  lamp.On <- stage == Rest
  yield
  let p = tank.Pressure
  match stage {
    Wait => if p < 50 { main(Fill, 0) } else { main(Wait, age) },
    Fill => if p > 200 or age > 30 { main(Rest, 0) } else { main(Fill, age + 1) },
    Rest => if age > 8 { main(Wait, 0) } else { main(Rest, age + 1) },
  }
}`;
  branchFree(source);
  const { code } = compile(source, { effort: 30 });
  expect(code).toMatch(ADVANCE);
  expect(code.split("\n").length).toBeLessThanOrEqual(17);
  agrees(source, code);
}, 120000);

const backoff = (test: string): string => `enum Stage { Idle, Retry }
device tank: GasSensor at d0
device pump: VolumePump at d1
device dial: LogicSwitch at d2
fn show(stage: Stage, wait: num) {
  pump.On <- stage == Retry
  yield
  main(stage, wait)
}
fn main(stage: Stage = Idle, wait: num = 1) {
  let p = tank.Pressure
  let mask = dial.Setting
  match stage {
    Idle => if p < mask { show(Retry, 1) } else { show(Idle, wait) },
    Retry => if ${test} { show(Idle, 1) } else { show(Retry, wait * 2) },
  }
}`;

test("a two state machine flips its state with the looked up condition", () => {
  const source = backoff("wait > 60");
  const direct = branchFree(source);
  expect(direct).toMatch(/^xor \S+ \S+ rr\d+$/m);
  const { code } = compile(source);
  expect(code).toMatch(/^xor \S+ \S+ rr\d+$/m);
  expect(code.split("\n").length).toBeLessThanOrEqual(direct.split("\n").length);
  agrees(source, code);
}, 120000);

test("a value that grows unobserved must not reach an operation that can fail", () => {
  const source = backoff("(wait & mask) > 0");
  expect(advanceCyclicStates(optimized(source))).toBe(false);
  const { code } = compile(source);
  expect(code).not.toMatch(ADVANCE);
  for (let seed = 1; seed <= 4; ++seed) {
    expect(differentialTest(source, code, 500, seed * 7919)).toBeUndefined();
  }
}, 120000);

test("a state with two different successors keeps its branches", () => {
  const source = `enum Stage { Wait, Fill, Rest }
device tank: GasSensor at d0
device pump: VolumePump at d1
device lamp: WallLight at d2
fn main(stage: Stage = Wait, age: num = 0) {
  let p = tank.Pressure
  let next = match stage {
    Wait if p < 50 => Fill,
    Wait if p > 900 => Rest,
    Fill if p > 200 or age > 30 => Rest,
    Rest if age > 8 => Wait,
    s => s,
  }
  pump.On <- next == Fill
  lamp.On <- next == Rest
  yield
  main(next, if next == stage { age + 1 } else { 0 })
}`;
  expect(advanceCyclicStates(optimized(source))).toBe(false);
  const { code } = compile(source, { effort: 30 });
  expect(code).not.toMatch(ADVANCE);
  agrees(source, code);
}, 120000);

test("numeric states that do not follow the cycle order keep their branches", () => {
  const numeric = (order: [number, number, number]): string => `device tank: GasSensor at d0
device pump: VolumePump at d1
device lamp: WallLight at d2
fn show(stage: num, age: num) {
  pump.On <- stage == ${order[1]}
  lamp.On <- stage == ${order[2]}
  yield
  main(stage, age)
}
fn main(stage: num = ${order[0]}, age: num = 0) {
  let p = tank.Pressure
  match stage {
    ${order[0]} => if p < 50 { show(${order[1]}, 0) } else { show(${order[0]}, age) },
    ${order[1]} => if p > 200 or age > 30 { show(${order[2]}, 0) } else { show(${order[1]}, age + 1) },
    _ => if age > 8 { show(${order[0]}, 0) } else { show(${order[2]}, age + 1) },
  }
}`;
  branchFree(numeric([0, 1, 2]));
  const shuffled = numeric([0, 2, 1]);
  expect(advanceCyclicStates(optimized(shuffled))).toBe(false);
  const { code } = compile(shuffled);
  expect(code).not.toMatch(ADVANCE);
  agrees(shuffled, code);
}, 120000);

test("a condition shared by two states is still computed into its table register", () => {
  const source = `device tank: GasSensor at d0
device pump: VolumePump at d1
device lamp: WallLight at d2
fn show(stage: num, age: num) {
  pump.On <- stage == 1
  lamp.On <- stage == 2
  yield
  main(stage, age)
}
fn main(stage: num = 0, age: num = 0) {
  let p = tank.Pressure
  let t = tank.Temperature
  match stage {
    0 => if p < 50 { show(1, 0) } else { if p > 400 and t < 3 { show(1, 0) } else { show(0, age + 1) } },
    1 => if p > 400 and t < 3 { show(2, 0) } else { show(1, age + 1) },
    _ => if age > 8 { show(0, 0) } else { show(2, age + 1) },
  }
}`;
  branchFree(source);
  const { code } = compile(source);
  expect(code).toMatch(ADVANCE);
  agrees(source, code);
}, 120000);

test("the struct airlock example compiles without a dispatch at both levels", () => {
  const source = readFileSync("examples/structs.solder", "utf8");
  for (const level of [1, 2] as const) {
    const { code } = compile(source, { level });
    expect(code.split("\n").length).toBeLessThanOrEqual(17);
    expect(code).toMatch(ADVANCE);
    agrees(source, code, level);
  }
}, 120000);

test("two independent states in one loop are left alone", () => {
  const source = `device sensorA: GasSensor at d0
device sensorB: GasSensor at d1
device heaterA: WallHeater at d2
device heaterB: WallHeater at d3
device beacon: FlashingLight at d4
fn main(a: bool = false, b: bool = false) {
  let ta = sensorA.Temperature
  let tb = sensorB.Temperature
  let na = if a { ta <= 0.9 } else { ta < 0.4 }
  let nb = if b { tb <= 0.9 } else { tb < 0.4 }
  heaterA.On <- na
  heaterB.On <- nb
  beacon.On <- na or nb
  yield
  main(na, nb)
}`;
  for (const level of [1, 2] as const) {
    const { code } = compile(source, { level });
    expect(code).toContain("l r");
    expect(code.match(/ d0 Temperature$/m)).not.toBeNull();
    for (let seed = 1; seed <= 6; ++seed) {
      expect(differentialTest(source, code, 300, seed * 104729, seed % 2 === 0, level === 1 && seed % 3 === 0, level === 2 ? "game" : "strict")).toBeUndefined();
    }
  }
});
