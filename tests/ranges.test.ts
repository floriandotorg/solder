import { expect, test } from "bun:test";
import { compile } from "../src/compiler";
import { Func, konst, vref, type Inst, type Operand } from "../src/ir/ir";
import { nanFreeVars, valueRanges } from "../src/opt/ranges";

const loop = (body: (func: Func, counter: Operand, reading: Operand) => Record<string, Inst>, next: string): { names: Map<string, number>; free: Set<number> } => {
  const func = new Func();
  const entry = func.newBlock();
  const counter = func.newVar();
  const header = func.newBlock([counter]);
  const reading = func.newVar();
  func.entry = entry.id;
  entry.term = { k: "jump", edge: { block: header.id, args: [konst(0)] } };
  const insts = body(func, vref(counter), vref(reading));
  header.insts = [{ k: "load", dst: reading, dev: { k: "pin", pin: 0 }, prop: konst(1) }, ...Object.values(insts), { k: "yield" }];
  const names = new Map(Object.entries(insts).flatMap(([name, inst]) => ("dst" in inst ? [[name, inst.dst] as const] : [])));
  names.set("counter", counter);
  names.set("reading", reading);
  header.term = { k: "jump", edge: { block: header.id, args: [vref(names.get(next) ?? counter)] } };
  return { names, free: nanFreeVars(func) };
};

const op = (func: Func, name: string, ...args: Operand[]): Inst => ({ k: "op", op: name, dst: func.newVar(), args });

test("a wrapped counter and everything derived from it is never NaN", () => {
  const { names, free } = loop((func, counter) => {
    const step = op(func, "add", counter, konst(1));
    const wrapped = op(func, "mod", vref("dst" in step ? step.dst : -1), konst(1200));
    const root = op(func, "sqrt", counter);
    const scaled = op(func, "mul", counter, konst(0.5));
    return { step, wrapped, root, scaled };
  }, "wrapped");
  for (const name of ["counter", "step", "wrapped", "root", "scaled"]) {
    expect(`${name}: ${free.has(names.get(name) ?? -1)}`).toBe(`${name}: true`);
  }
});

test("an unbounded counter stays NaN-free but its remainder and difference do not", () => {
  const { names, free } = loop((func, counter) => {
    const step = op(func, "mul", counter, konst(2));
    const grown = op(func, "add", vref("dst" in step ? step.dst : -1), konst(1));
    const remainder = op(func, "mod", counter, konst(4));
    const difference = op(func, "sub", counter, counter);
    return { step, grown, remainder, difference };
  }, "grown");
  expect(free.has(names.get("counter") ?? -1)).toBe(true);
  expect(free.has(names.get("grown") ?? -1)).toBe(true);
  expect(free.has(names.get("remainder") ?? -1)).toBe(false);
  expect(free.has(names.get("difference") ?? -1)).toBe(false);
});

test("readings and arithmetic on them can be NaN while comparisons and bit operations cannot", () => {
  const { names, free } = loop((func, counter, reading) => {
    const shifted = op(func, "add", reading, konst(1));
    const clamped = op(func, "clamp", reading, konst(0), konst(10));
    const below = op(func, "slt", reading, konst(5));
    const masked = op(func, "and", reading, konst(7));
    const chosen = op(func, "select", reading, konst(3), counter);
    const quotient = op(func, "div", counter, counter);
    const offset = op(func, "add", counter, konst(1));
    const safe = op(func, "div", counter, vref("dst" in offset ? offset.dst : -1));
    return { shifted, clamped, below, masked, chosen, quotient, offset, safe };
  }, "counter");
  const expected = { reading: false, shifted: false, clamped: false, below: true, masked: true, chosen: true, quotient: false, safe: true };
  for (const [name, value] of Object.entries(expected)) {
    expect(`${name}: ${free.has(names.get(name) ?? -1)}`).toBe(`${name}: ${value}`);
  }
});

test("a comparison is inverted for a counter but not for a reading", () => {
  const header = "device sensor: GasSensor at d0\ndevice light: WallLight at d1\ndevice display: ConsoleLED5 at d2\n";
  const counted = compile(`${header}fn main(n: num = 0) {
    if n < 5 { display.Setting <- sensor.Pressure }
    light.On <- true
    yield
    main((n + 1) % 9)
  }`).code;
  expect(counted).toMatch(/^bge \S+ 5 /m);
  const measured = compile(`${header}fn main() {
    let p = sensor.Pressure
    if p < 5 { display.Setting <- sensor.Temperature }
    light.On <- true
    yield
    main()
  }`).code;
  expect(measured).not.toMatch(/^bge /m);
  expect(measured).toMatch(/^blt \S+ 5 /m);
});

test("a packed table read is bounded by the fields it can reach", () => {
  const func = new Func();
  const entry = func.newBlock();
  func.entry = entry.id;
  const reading = func.newVar();
  const cell = op(func, "clamp", vref(reading), konst(1), konst(6));
  const start = op(func, "sll", vref("dst" in cell ? cell.dst : -1), konst(2));
  const field = op(func, "ext", konst(39138114), vref("dst" in start ? start.dst : -1), konst(3));
  const loose = op(func, "ext", konst(39138114), vref(reading), konst(3));
  entry.insts = [{ k: "load", dst: reading, dev: { k: "pin", pin: 0 }, prop: konst(1) }, cell, start, field, loose];
  entry.term = { k: "halt" };
  const ranges = valueRanges(func);
  expect(ranges.get("dst" in field ? field.dst : -1)).toEqual({ lo: 2, hi: 5, nan: false });
  expect(ranges.get("dst" in loose ? loose.dst : -1)?.lo).toBeLessThan(0);
});
