import { expect, test } from "bun:test";
import { bisectLadders } from "../src/backend/ladder";
import { compile } from "../src/compiler";
import { game } from "../src/game";
import { Ic10Machine } from "../src/ic10/machine";
import { pureOps } from "../src/ic10/semantics";
import { makeDevice, World } from "../src/ic10/world";
import { differentialTest, seededRng } from "../src/interp/harness";
import { konst, vref, type Inst, type Operand } from "../src/ir/ir";
import { parse } from "../src/lang/parser";
import { lowerProgram } from "../src/lower/lower";

const neighbor = (value: number, up: boolean): number => {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  view.setBigUint64(0, view.getBigUint64(0) + ((value > 0) === up ? 1n : -1n));
  return view.getFloat64(0);
};

const around = (limits: number[]): number[] => [
  NaN, -Infinity, Infinity, -1e9, 1e9, -1, 0, -0, 1,
  ...limits.flatMap((l) => [neighbor(l, false), l, neighbor(l, true), l - 0.01, l + 0.01]),
];

const faithful = (source: string, code: string): void => {
  for (let seed = 1; seed <= 6; ++seed) {
    const divergence = differentialTest(source, code, 300, seed * 7919, seed % 2 === 0, seed % 3 === 0);
    expect(divergence ? `seed ${seed} tick ${divergence.tick}: expected ${divergence.expected} but got ${divergence.actual}\n${code}` : undefined).toBeUndefined();
  }
};

const output = (source: string, code: string, reading: number, property: string): number => {
  const { devices } = lowerProgram(parse(source));
  const pins = devices.flatMap((d) => (d.binding.k === "pin" ? [makeDevice(d.info.prefab)] : []));
  const [input, target] = pins;
  if (!input || !target) {
    throw new Error("the program needs an input on d0 and an output on d1");
  }
  input.values.set(game.logicTypes.Ratio ?? -1, reading);
  input.values.set(game.logicTypes.Temperature ?? -1, reading);
  const machine = new Ic10Machine(code, new World(pins, [], makeDevice("StructureCircuitHousing")));
  for (let n = 0; n < 16; ++n) {
    machine.registers[n] = 77.5 - n;
  }
  machine.tick();
  expect(machine.error).toBeUndefined();
  return target.values.get(game.logicTypes[property] ?? -1) ?? NaN;
};

const ladder = (body: string): string => `
device sensor: GasSensor at d0
device display: ConsoleLED5 at d1
fn main() {
  let x = sensor.Temperature
  display.Setting <- ${body}
  yield
  main()
}`;

const checkLadder = (body: string, limits: number[], reference: (x: number) => number): string => {
  const source = ladder(body);
  const { code } = compile(source, { effort: 30 });
  faithful(source, code);
  for (const x of around(limits)) {
    expect(`${x}: ${output(source, code, x, "Setting")}`).toBe(`${x}: ${reference(x)}`);
  }
  return code;
};

test("a four-step color ladder becomes a binary search", () => {
  const source = `
import std.color
device battery: Battery at d0
device led: ConsoleLED5 at d1
fn main() {
  led.Color <- color.level(battery.Ratio)
  yield
  main()
}`;
  const { code } = compile(source, { effort: 30 });
  faithful(source, code);
  const reference = (r: number): number => (r < 0.25 ? 4 : r < 0.5 ? 3 : r < 0.75 ? 5 : 2);
  for (const ratio of around([0.25, 0.5, 0.75])) {
    expect(`${ratio}: ${output(source, code, ratio, "Color")}`).toBe(`${ratio}: ${reference(ratio)}`);
  }
  expect(code.split("\n").length).toBeLessThanOrEqual(9);
});

test("a ladder with inclusive and exclusive bounds keeps every boundary", () => {
  const code = checkLadder(
    "if x <= 280 { 7 } else if x < 290 { 6 } else if x <= 300 { 4 } else { 5 }",
    [280, 290, 300],
    (x) => (x <= 280 ? 7 : x < 290 ? 6 : x <= 300 ? 4 : 5),
  );
  expect(code.split("\n").length).toBeLessThanOrEqual(9);
});

test("a descending ladder sends NaN to the lowest step", () => {
  const code = checkLadder(
    "if x > 300 { 2 } else if x > 290 { 5 } else if x > 280 { 3 } else { 4 }",
    [280, 290, 300],
    (x) => (x > 300 ? 2 : x > 290 ? 5 : x > 280 ? 3 : 4),
  );
  expect(code.split("\n").length).toBeLessThanOrEqual(9);
});

test("ladders without a short combination stay correct", () => {
  checkLadder(
    "if x < 280 { 11 } else if x < 290 { 3.5 } else if x < 300 { -7 } else { 40 }",
    [280, 290, 300],
    (x) => (x < 280 ? 11 : x < 290 ? 3.5 : x < 300 ? -7 : 40),
  );
  checkLadder(
    "if x < 280 { 2 } else if x < 290 { 1 } else { 0 }",
    [280, 290],
    (x) => (x < 280 ? 2 : x < 290 ? 1 : 0),
  );
  checkLadder(
    "if x < 280 { 1 } else if x > 300 { 2 } else if x < 290 { 3 } else { 4 }",
    [280, 290, 300],
    (x) => (x < 280 ? 1 : x > 300 ? 2 : x < 290 ? 3 : 4),
  );
  checkLadder(
    "if x < 280 { 4 } else if x < 290 { 3 } else if x < 300 { 5 } else if x < 310 { 2 } else { 9 }",
    [280, 290, 300, 310],
    (x) => (x < 280 ? 4 : x < 290 ? 3 : x < 300 ? 5 : x < 310 ? 2 : 9),
  );
});

test("a three-step ladder with unit steps adds two comparisons", () => {
  const code = checkLadder(
    "if x < 280 { 2 } else if x < 290 { 1 } else { 0 }",
    [280, 290],
    (x) => (x < 280 ? 2 : x < 290 ? 1 : 0),
  );
  expect(code.split("\n").length).toBeLessThanOrEqual(7);
});

type Op = Extract<Inst, { k: "op" }>;

const run = (insts: Inst[], x: number, result: number): number => {
  const env = new Map<number, number>([[0, x]]);
  for (const inst of insts) {
    if (inst.k === "op") {
      env.set(inst.dst, pureOps[inst.op]?.eval(inst.args.map((a) => (a.k === "c" ? a.v : (env.get(a.id) ?? NaN)))) ?? NaN);
    }
  }
  return env.get(result) ?? NaN;
};

test("random ladders keep their value at every boundary, for NaN and for infinities", () => {
  const rng = seededRng(90210);
  const pick = <T>(first: T, ...rest: T[]): T => [first, ...rest][Math.floor(rng() * (rest.length + 1))] ?? first;
  let rewritten = 0;
  for (let round = 0; round < 600; ++round) {
    const limits = [-2.5, 0, 0.25, 1, 7, 280].sort(() => rng() - 0.5).slice(0, 1 + Math.floor(rng() * 4));
    let next = 0;
    const insts: Op[] = [];
    const emit = (op: string, args: Operand[]): Operand => {
      insts.push({ k: "op", op, dst: ++next, args });
      return vref(next);
    };
    const value = (): Operand => konst(pick(0, 1, 2, 3, 4, 5, 7, -1, 2.5));
    const tests = limits.map((limit) => emit(pick("slt", "sle", "sgt", "sge"), rng() < 0.85 ? [vref(0), konst(limit)] : [konst(limit), vref(0)]));
    const tree = tests.reduceRight((rest, flag) => (rng() < 0.8 ? emit("select", [flag, value(), rest]) : emit("select", [flag, rest, value()])), value());
    if (tree.k !== "v") {
      continue;
    }
    const uses = new Map(insts.map((i) => [i.dst, 1]));
    let fresh = 1000;
    const result = bisectLadders(insts, uses, () => ++fresh);
    rewritten += Number(result !== insts);
    if (result !== insts) {
      expect(result.length).toBeLessThan(insts.length);
    }
    for (const x of around(limits)) {
      const expected = run(insts, x, tree.id);
      const actual = run(result, x, tree.id);
      expect(Object.is(actual, expected) ? "" : `round ${round}, x = ${x}: expected ${expected} but got ${actual}`).toBe("");
    }
  }
  expect(rewritten).toBeGreaterThan(60);
});

test("a four-step ladder on evenly spaced thresholds reads a packed table", () => {
  const source = `
import std.color
device battery: Battery at d0
device led: ConsoleLED5 at d1
fn main() {
  led.Color <- color.level(battery.Ratio)
  yield
  main()
}`;
  const { code } = compile(source, { effort: 30 });
  faithful(source, code);
  const reference = (r: number): number => (r < 0.25 ? 4 : r < 0.5 ? 3 : r < 0.75 ? 5 : 2);
  for (const ratio of around([0.25, 0.5, 0.75])) {
    expect(`${ratio}: ${output(source, code, ratio, "Color")}`).toBe(`${ratio}: ${reference(ratio)}`);
  }
  expect(code).toContain("ext ");
  expect(code.split("\n").length).toBeLessThanOrEqual(7);
});

test("a ladder that sends NaN to its lowest step scales and clamps in one instruction", () => {
  const code = checkLadder(
    "if x >= 0.75 { 2 } else if x >= 0.5 { 5 } else if x >= 0.25 { 3 } else { 4 }",
    [0.25, 0.5, 0.75],
    (x) => (x >= 0.75 ? 2 : x >= 0.5 ? 5 : x >= 0.25 ? 3 : 4),
  );
  expect(code).toContain("lerp ");
  expect(code.split("\n").length).toBeLessThanOrEqual(7);
});

test("a ladder inside the unit interval keeps a table cell free for NaN without a clamp", () => {
  const code = checkLadder(
    "if x < 0.2 { 4 } else if x < 0.4 { 3 } else if x < 0.6 { 5 } else if x < 0.8 { 2 } else { 6 }",
    [0.2, 0.4, 0.6, 0.8],
    (x) => (x < 0.2 ? 4 : x < 0.4 ? 3 : x < 0.6 ? 5 : x < 0.8 ? 2 : 6),
  );
  expect(code).toContain("ext ");
  expect(code).not.toContain("clamp ");
  expect(code.split("\n").length).toBeLessThanOrEqual(7);
});

test("a ladder without an exact interpolation scales and clamps before the table", () => {
  const code = checkLadder(
    "if x < 0.3 { 4 } else if x < 0.5 { 3 } else if x < 0.7 { 5 } else if x < 0.9 { 2 } else { 6 }",
    [0.3, 0.5, 0.7, 0.9],
    (x) => (x < 0.3 ? 4 : x < 0.5 ? 3 : x < 0.7 ? 5 : x < 0.9 ? 2 : 6),
  );
  expect(code).toContain("ext ");
  expect(code.split("\n").length).toBeLessThanOrEqual(9);
});

test("a long ladder with a common step subtracts the offset before the table", () => {
  const code = checkLadder(
    "if x < 280 { 4 } else if x < 290 { 3 } else if x < 300 { 5 } else if x < 310 { 2 } else if x < 320 { 7 } else { 1 }",
    [280, 290, 300, 310, 320],
    (x) => (x < 280 ? 4 : x < 290 ? 3 : x < 300 ? 5 : x < 310 ? 2 : x < 320 ? 7 : 1),
  );
  expect(code).toContain("ext ");
  expect(code.split("\n").length).toBeLessThanOrEqual(9);
});

test("a long ladder on integer thresholds needs no scaling", () => {
  const code = checkLadder(
    "if x < 2 { 1 } else if x < 3 { 0 } else if x < 4 { 1 } else if x < 6 { 0 } else if x < 7 { 1 } else { 0 }",
    [2, 3, 4, 6, 7],
    (x) => (x < 2 ? 1 : x < 3 ? 0 : x < 4 ? 1 : x < 6 ? 0 : x < 7 ? 1 : 0),
  );
  expect(code).toContain("ext ");
  expect(code).not.toContain("mul ");
  expect(code.split("\n").length).toBeLessThanOrEqual(7);
});

test("ladders that fit no table keep their comparisons", () => {
  const uneven = checkLadder(
    "if x < 0.3 { 4 } else if x < 0.55 { 3 } else if x < 0.93 { 5 } else if x < 1.7 { 2 } else { 6 }",
    [0.3, 0.55, 0.93, 1.7],
    (x) => (x < 0.3 ? 4 : x < 0.55 ? 3 : x < 0.93 ? 5 : x < 1.7 ? 2 : 6),
  );
  expect(uneven).not.toContain("ext ");
  const fractional = checkLadder(
    "if x < 1 { 0.5 } else if x < 2 { 3 } else if x < 3 { -5 } else if x < 4 { 2 } else { 6 }",
    [1, 2, 3, 4],
    (x) => (x < 1 ? 0.5 : x < 2 ? 3 : x < 3 ? -5 : x < 4 ? 2 : 6),
  );
  expect(fractional).not.toContain("ext ");
  checkLadder(
    "if x <= 1 { 4 } else if x < 2 { 3 } else if x <= 3 { 5 } else if x < 4 { 2 } else { 6 }",
    [1, 2, 3, 4],
    (x) => (x <= 1 ? 4 : x < 2 ? 3 : x <= 3 ? 5 : x < 4 ? 2 : 6),
  );
  checkLadder(
    "if x < -2 { 4 } else if x < -1 { 3 } else if x < 0 { 5 } else if x < 1 { 2 } else { 6 }",
    [-2, -1, 0, 1],
    (x) => (x < -2 ? 4 : x < -1 ? 3 : x < 0 ? 5 : x < 1 ? 2 : 6),
  );
});

test("random ladders on a grid keep their value in every table form", () => {
  const rng = seededRng(4711);
  const pick = <T>(first: T, ...rest: T[]): T => [first, ...rest][Math.floor(rng() * (rest.length + 1))] ?? first;
  let tables = 0;
  let ramps = 0;
  for (let round = 0; round < 400; ++round) {
    const grid = pick([0.25, 0.5, 0.75, 1, 1.25, 1.5], [10, 20, 30, 40, 50, 60], [1, 2, 3, 4, 5, 6], [0.1, 0.2, 0.3, 0.4, 0.5, 0.6], [280, 285, 290, 295, 300], [-2, -1, 1, 2, 3], [0.2, 0.4, 0.6, 0.8, 1], [0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875], [-1, 0, 1, 2]);
    const limits = [...grid].sort(() => rng() - 0.5).slice(0, 2 + Math.floor(rng() * 4));
    let next = 0;
    const insts: Op[] = [];
    const emit = (op: string, args: Operand[]): Operand => {
      insts.push({ k: "op", op, dst: ++next, args });
      return vref(next);
    };
    const value = (): Operand => konst(pick(0, 1, 2, 3, 4, 5, 7, 12));
    const below = rng() < 0.5;
    const strict = rng() < 0.8;
    const tests = limits.map((limit) => emit(below ? (strict ? "slt" : "sle") : (strict ? "sge" : "sgt"), [vref(0), konst(limit)]));
    const tree = tests.reduceRight((rest, flag) => emit("select", [flag, value(), rest]), value());
    if (tree.k !== "v") {
      continue;
    }
    const uses = new Map(insts.map((i) => [i.dst, 1]));
    let fresh = 1000;
    const lookup = { nanFree: new Set<number>(round % 5 === 0 ? [0] : []), used: false };
    const result = bisectLadders(insts, uses, () => ++fresh, lookup);
    tables += Number(lookup.used);
    ramps += Number(result.some((i) => i.k === "op" && i.op === "lerp"));
    if (result !== insts) {
      expect(result.length).toBeLessThan(insts.length);
    }
    const inputs = around(limits).filter((x) => !lookup.nanFree.has(0) || !Number.isNaN(x));
    for (const x of [...inputs, ...limits.flatMap((l) => [l / 2, l * 1.5, l + 2.5, l - 2.5])]) {
      const expected = run(insts, x, tree.id);
      const actual = run(result, x, tree.id);
      expect(Object.is(actual, expected) ? "" : `round ${round}, x = ${x}: expected ${expected} but got ${actual}\n${JSON.stringify(result)}`).toBe("");
    }
  }
  expect(tables).toBeGreaterThan(80);
  expect(ramps).toBeGreaterThan(25);
});
