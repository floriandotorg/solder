import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { render, type LInst } from "../src/backend/emit";
import { rollLoops } from "../src/backend/loops";
import { num, reg } from "../src/backend/mir";
import { compile } from "../src/compiler";
import { game } from "../src/game";
import { Ic10Machine, makeDevice, World } from "../src/ic10/machine";
import { differentialTest } from "../src/interp/harness";
import { Func, konst, vref } from "../src/ir/ir";
import { eliminateDeadCode } from "../src/opt/dce";
import { foldConstants } from "../src/opt/fold";

test("validation detects an incorrect stack write even without a device output", () => {
  const source = "fn main() { self.mem(4) <- 3 }";
  expect(differentialTest(source, "put db 4 2", 1, 1)?.tick).toBe(1);
});

const workload = (name: string) => readFileSync(`bench/arena/${name}.solder`, "utf8");

test("consecutive pins share a loop with a fresh counter", () => {
  const source = workload("irrigation");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(16);
  expect(code).toMatch(/l r\d+ dr\d+ Ratio/);
  expect(differentialTest(source, code, 100, 444, true)).toBeUndefined();
});

test("an irregular device order preserves the specified sequence", () => {
  const source = workload("dashboard").replace("a, b, c, d, e, f", "d, b, f, a, e, c");
  expect(differentialTest(source, compile(source).code, 10, 123, true)).toBeUndefined();
});

test("offset memory streams share a loop without changing read and write order", () => {
  for (const name of ["history", "battery"]) {
    const source = workload(name);
    const { code, lines } = compile(source);
    expect(lines).toBeLessThanOrEqual(16);
    expect(differentialTest(source, code, 100, 444, true)).toBeUndefined();
  }
});

test("loop overhead stays within the instruction budget", () => {
  const source = workload("history")
    .replace(/\[0, .*?\]/, `[${Array.from({ length: 55 }, (_, n) => n).join(", ")}]`)
    .replace("mem(15)", "mem(55)");
  expect(differentialTest(source, compile(source).code, 100, 444, true)).toBeUndefined();
});

test("opposite equality tests can share one comparison for boolean logic", () => {
  for (const op of ["and", "or"]) {
    const source = `
      device sensor: GasSensor at d0
      device heater: WallHeater at d1
      device light: WallLight at d2
      fn main() {
        let p = sensor.Pressure
        heater.On <- sensor.Temperature < 290 ${op} p != 1
        light.On <- p == 1
        yield
        main()
      }`;
    const { code, lines } = compile(source);
    expect(lines).toBeLessThanOrEqual(9);
    expect(differentialTest(source, code, 200, 999)).toBeUndefined();
  }
});

test("arena rejects incorrect slot writes and premature termination", () => {
  const source = `
    device sorter: Sorter at d0
    fn main() {
      yield
      main()
    }`;
  expect(differentialTest(source, "ss d0 0 OccupantHash 1\nyield\nj 0", 2, 1, true)?.tick).toBe(1);
  expect(differentialTest(source, "yield", 2, 1, true)?.tick).toBe(1);
});

test("plain compilation preserves the unrolled machine code", () => {
  expect(compile(workload("irrigation"), { optimize: false }).code).not.toContain("blt");
});

test("repeated forward branches stay local to each loop iteration", () => {
  const source = workload("atmosphere");
  const { code, lines } = compile(source, { search: { maxDepth: 0 } });
  expect(lines).toBeLessThanOrEqual(16);
  expect(differentialTest(source, code, 600, 1234, true)).toBeUndefined();
});

test("if-conversion across repeated branches keeps loop bodies compact", () => {
  for (const [name, limit] of [["atmosphere", 14], ["conveyors", 13], ["dashboard", 14]] as const) {
    const source = workload(name);
    const { code, lines } = compile(source);
    expect(lines).toBeLessThanOrEqual(limit);
    expect(differentialTest(source, code, 100, 177, true)).toBeUndefined();
  }
});

test("loop formation requires matching branch destinations and a single entry", () => {
  const branch = (label: number): LInst => ({
    op: "beqz", ops: [reg(0)], labels: [], target: { label, yieldFirst: false },
  });
  const body = (n: number, target: number): LInst[] => [
    { op: "get", ops: [reg(0), { k: "d", text: "db" }, num(n)], labels: [] },
    branch(target),
    { op: "move", ops: [reg(0), num(1)], labels: [2 * n] },
    { op: "put", ops: [{ k: "d", text: "db" }, num(n), reg(0)], labels: [2 * n + 1] },
  ];
  const alloc = new Map([[0, 0]]);
  const matching = [...body(0, 1), ...body(1, 3)];
  expect(render(rollLoops(matching, alloc) ?? [], new Map())).toEqual([
    "get r0 db sp", "beqz r0 3", "move r0 1", "push r0", "blt sp 2 0",
  ]);
  expect(rollLoops(matching, new Map([[0, 16]]))).toHaveLength(7);
  expect(rollLoops([branch(1), ...matching], alloc)).toBeUndefined();
  expect(rollLoops([branch(3), ...matching], alloc)).toBeUndefined();
  expect(rollLoops([...body(0, 1), ...body(1, 2)], alloc)).toBeUndefined();
});

test("arena detects transient device changes even when the final value matches", () => {
  const source = "device light: WallLight at d0\nfn main() { light.On <- false }";
  expect(differentialTest(source, "s d0 On 1\ns d0 On 0", 1, 1, true)?.tick).toBe(1);
});

for (const [name, limit] of [
  ["pressurelog", 13],
  ["downsample", 23],
  ["telemetry", 18],
  ["levels", 12],
  ["zones", 15],
  ["smoothing", 30],
] as const) {
  test(`compact controller preserves execution for ${name}`, () => {
    const source = readFileSync(`bench/controllers/${name}.solder`, "utf8");
    const { code, lines } = compile(source);
    expect(differentialTest(source, code, 100, 444, true)).toBeUndefined();
    expect(lines).toBeLessThanOrEqual(limit);
  });
}

test("a final sequential stack write advances the loop counter", () => {
  const source = workload("history");
  const { code } = compile(source);
  expect(code).toContain("push ");
  expect(differentialTest(source, code, 100, 742, true)).toBeUndefined();
});

test("arena detects a spinning chip with the same visible outputs", () => {
  const source = "fn main() { yield main() }";
  expect(differentialTest(source, "j 0", 2, 1, true)?.tick).toBe(1);
});

const benchmark = (name: string) => readFileSync(`bench/workloads/${name}.solder`, "utf8");

for (const [name, limit] of [
  ["forecast", 21],
  ["unpack", 15],
  ["profile", 18],
  ["pages", 29],
  ["playback", 17],
  ["beacon", 8],
  ["ramp", 14],
  ["alarm", 15],
] as const) {
  test(`compact workload preserves tick boundaries for ${name}`, () => {
    const source = benchmark(name);
    const { code, lines } = compile(source);
    expect(differentialTest(source, code, 120, 31337, true)).toBeUndefined();
    expect(lines).toBeLessThanOrEqual(limit);
  });
}

test("the tick budget counts paths between pauses and rejects cycles that can skip them", () => {
  const jump: LInst = { op: "j", ops: [], target: { label: 1, yieldFirst: false }, labels: [] };
  const writes: LInst[] = Array.from({ length: 18 }, (_, n) => ({
    op: "put", ops: [{ k: "d", text: "db" }, num(n), num(n)], labels: [],
  }));
  const block: LInst[] = [{ op: "yield", ops: [], labels: [] }, ...writes];
  const start: LInst = { op: "move", ops: [reg(0), num(1)], labels: [1] };
  const padding: LInst[] = Array.from({ length: 40 }, () => ({ op: "yield", ops: [], labels: [] }));
  const code = [start, ...padding, ...block, ...block, ...block, ...block, jump];
  const alloc = new Map([[0, 0]]);
  expect(rollLoops(code, alloc)?.length).toBeLessThan(70);
  expect(rollLoops([start, { ...jump, op: "beqz", ops: [reg(0)] }, ...block], alloc)).toBeUndefined();
});

test("interleaved sensor records use consecutive pushes", () => {
  const source = readFileSync("bench/controllers/telemetry.solder", "utf8");
  const { code, lines } = compile(source);
  expect(differentialTest(source, code, 120, 71, true)).toBeUndefined();
  expect(code.match(/^push /gm)).toHaveLength(3);
  expect(lines).toBeLessThanOrEqual(14);
});

test("stack addresses reused after a write retain their pre-increment values", () => {
  const source = `
    device sensor: GasSensor at d0
    fn main() {
      [0, 2, 4, 6, 8, 10].forEach(fn(n) => {
        self.mem(n) <- sensor.Pressure
        self.mem(n + 1) <- self.mem(n) + n
      })
      yield
      main()
    }`;
  expect(differentialTest(source, compile(source).code, 100, 91, true)).toBeUndefined();
});

test("two writes to the same address only advance the stack once", () => {
  const source = `
    device sensor: GasSensor at d0
    fn main() {
      [0, 1, 2, 3, 4, 5].forEach(fn(n) => {
        self.mem(n) <- sensor.Pressure
        self.mem(n) <- self.mem(n) * 2
      })
      yield
      main()
    }`;
  expect(differentialTest(source, compile(source).code, 100, 103, true)).toBeUndefined();
});

const sequence = (name: string) => readFileSync(`bench/sequences/${name}.solder`, "utf8");

test("small binary fractions round trip through assembly", () => {
  const source = "fn main() { self.mem(0) <- 0.5 ** 21 }";
  expect(differentialTest(source, compile(source).code, 1, 123, true)).toBeUndefined();
});

test("arena detects replacing a timed sleep with a single yield even without writes", () => {
  const source = "fn main() { yield sleep 2 main() }";
  expect(differentialTest(source, "yield\nyield\nj 0", 5, 1, true)?.tick).toBe(2);
});

test("timed sequences share a loop without changing pauses", () => {
  for (const name of ["countdown", "climate", "review", "purge", "tracker"]) {
    const source = sequence(name);
    const { code, lines } = compile(source);
    expect(differentialTest(source, code, 600, 117, true)).toBeUndefined();
    expect(lines).toBeLessThanOrEqual(16);
  }
});

test("exact fractional progressions share counters", () => {
  for (const name of ["dimmer", "mixing", "flow", "thermal", "valves", "oxygen"]) {
    const source = sequence(name);
    const { code, lines } = compile(source);
    expect(differentialTest(source, code, 120, 173, true)).toBeUndefined();
    expect(lines).toBeLessThanOrEqual(18);
  }
});

test("inexact decimal steps never accumulate rounding errors", () => {
  const source = "fn main() { range(32).forEach(fn(n) => { self.mem(n) <- n * 0.1 yield }) main() }";
  expect(differentialTest(source, compile(source).code, 100, 31, true)).toBeUndefined();
});

test("geometric progressions keep their exact tick order", () => {
  for (const name of ["bitwalk", "gain", "attenuation"]) {
    const source = sequence(name);
    const { code, lines } = compile(source);
    expect(differentialTest(source, code, 120, 714, true)).toBeUndefined();
    expect(lines).toBeLessThanOrEqual(16);
  }
});

test("a broken progression keeps the exceptional value", () => {
  const source = "fn main() { [1, 2, 4, 8, 16, 33, 64, 128].forEach(fn(x, n) => { self.mem(n) <- x yield }) main() }";
  expect(differentialTest(source, compile(source).code, 100, 31, true)).toBeUndefined();
});

test("quadratic sequences share a changing stride", () => {
  for (const name of ["distance", "resistance", "softstart"]) {
    const source = sequence(name);
    const { code, lines } = compile(source);
    expect(differentialTest(source, code, 180, 815, true)).toBeUndefined();
    expect(lines).toBeLessThanOrEqual(18);
  }
});

test("reversing and interrupted strides preserve every sample", () => {
  for (const values of ["9, 4, 1, 0, 1, 4, 9, 16", "1, 4, 9, 16, 25, 38, 49", "0, -1, -4, -9, -16, -25, -36"]) {
    const source = `fn main() { [${values}].forEach(fn(x, n) => { self.mem(n) <- x yield }) main() }`;
    expect(differentialTest(source, compile(source).code, 100, 435, true)).toBeUndefined();
  }
});

test("writes can advance the stack before a pause or independent output", () => {
  for (const source of [benchmark("playback"), sequence("climate"), sequence("charge")]) {
    const { code } = compile(source);
    expect(differentialTest(source, code, 180, 815, true)).toBeUndefined();
    expect(code).toContain("push ");
  }
});

test("adjacent memory loops reuse the stack pointer on fallthrough", () => {
  const source = readFileSync("bench/controllers/smoothing.solder", "utf8");
  const { code } = compile(source);
  expect(differentialTest(source, code, 180, 815, true)).toBeUndefined();
  expect(code.match(/^move sp /gm)).toHaveLength(1);
});

test("a yield between samples stays before the next repeated calculation", () => {
  for (const [name, limit] of [["attenuation", 10], ["distance", 11]] as const) {
    const source = sequence(name);
    const { code, lines } = compile(source);
    expect(differentialTest(source, code, 120, 815, true)).toBeUndefined();
    expect(lines).toBeLessThanOrEqual(limit);
  }
});

test("descending stack reads reuse the pointer after a recording loop", () => {
  const source = sequence("review");
  const { code, lines } = compile(source);
  expect(differentialTest(source, code, 400, 35, true)).toBeUndefined();
  expect(code).toContain("pop ");
  expect(lines).toBeLessThanOrEqual(10);
});

test("descending reads preserve addresses before and after the pop", () => {
  const source = `fn main() {
    range(20, 0, -1).forEach(fn(n) => {
      self.mem(n + 50) <- n
      self.mem(n + 30) <- self.mem(n) + n
    })
    yield
    main()
  }`;
  expect(differentialTest(source, compile(source).code, 10, 35, true)).toBeUndefined();
});

test("derived thresholds and squares avoid an independent recurrence", () => {
  for (const [source, limit] of [
    [readFileSync("bench/controllers/levels.solder", "utf8"), 10],
    [sequence("softstart"), 9],
    [sequence("resistance"), 14],
  ] as const) {
    const { code, lines } = compile(source);
    expect(differentialTest(source, code, 200, 125, true)).toBeUndefined();
    expect(lines).toBeLessThanOrEqual(limit);
  }
});

test("identity operations can keep the first sample in a counted loop", () => {
  for (const [source, limit] of [[sequence("resistance"), 10], [benchmark("pages"), 21]] as const) {
    const { code, lines } = compile(source);
    expect(differentialTest(source, code, 300, 203, true)).toBeUndefined();
    expect(lines).toBeLessThanOrEqual(limit);
  }
});

test("mirrored ramps share one body and preserve both peak samples", () => {
  const source = sequence("dimmer");
  const { code, lines } = compile(source);
  expect(differentialTest(source, code, 120, 71, true)).toBeUndefined();
  expect(lines).toBeLessThanOrEqual(10);
});

test("mirrored ramps distinguish odd lengths, valleys and interruptions", () => {
  for (const values of ["5,4,3,2,1,2,3,4,5", "1,2,3,4,4,3,2,0", "0,1,2,3,4,3,2,1,0"]) {
    const source = `fn main() { [${values}].forEach(fn(x) => { self.mem(10) <- x yield }) main() }`;
    expect(differentialTest(source, compile(source).code, 60, 90, true)).toBeUndefined();
  }
});

test("periodic outputs share one modulo counter across states", () => {
  const source = readFileSync("bench/programs/blinker.solder", "utf8");
  for (const program of [source, source.replaceAll("lit(5)", "lit(8)").replace("dark(3)", "dark(7)")]) {
    const { code, lines } = compile(program);
    expect(differentialTest(program, code, 120, 26, true)).toBeUndefined();
    expect(lines).toBeLessThanOrEqual(6);
  }
  const startup = source.replace("main() = lit(5)", "main() = lit(2)");
  expect(differentialTest(startup, compile(startup).code, 120, 26, true)).toBeUndefined();
});

test("continuous circular recordings wrap the stack pointer without a reset branch", () => {
  for (const [source, limit] of [[sequence("charge"), 9], [sequence("climate"), 7], [benchmark("beacon"), 6]] as const) {
    const { code, lines } = compile(source);
    expect(differentialTest(source, code, 600, 41, true)).toBeUndefined();
    expect(lines).toBeLessThanOrEqual(limit);
  }
});

test("adjacent memory passes share reads only when later writes cannot alias", () => {
  const source = readFileSync("bench/controllers/smoothing.solder", "utf8");
  const { code, lines } = compile(source);
  expect(differentialTest(source, code, 120, 713, true)).toBeUndefined();
  expect(lines).toBeLessThanOrEqual(21);
  for (const other of [source.replace("mem(14 + i)", "mem(8 + i)"), source.replace("abs(self.mem(i)", "abs(self.mem(i + 8)")]) {
    expect(differentialTest(other, compile(other).code, 60, 744, true)).toBeUndefined();
  }
});

test("returning the stack pointer to zero removes only balanced resets", () => {
  const source = sequence("review");
  const { code, lines } = compile(source);
  expect(differentialTest(source, code, 600, 753, true)).toBeUndefined();
  expect(lines).toBeLessThanOrEqual(9);
  const partial = source.replace("19, -1", "19, 3");
  expect(differentialTest(partial, compile(partial).code, 600, 753, true)).toBeUndefined();
});

test("the stack pointer indexes interleaved records with exact division", () => {
  const source = readFileSync("bench/controllers/telemetry.solder", "utf8");
  const { code, lines } = compile(source);
  expect(differentialTest(source, code, 120, 713, true)).toBeUndefined();
  expect(lines).toBeLessThanOrEqual(13);
});

test("guarded comparisons against nested thresholds share one branch", () => {
  const source = `device dial: LogicDial at d0
    device light: WallLight at d1
    fn main(on: bool = false) {
      let x = dial.Setting
      let active = if x < 20 { true } else if on and x < 30 { true } else { false }
      light.On <- active
      yield
      main(active)
    }`;
  const { code, lines } = compile(source);
  expect(differentialTest(source, code, 600, 310, true)).toBeUndefined();
  expect(lines).toBeLessThanOrEqual(6);
  const reversed = source.replace("x < 30", "x < 10");
  expect(differentialTest(reversed, compile(reversed).code, 600, 310, true)).toBeUndefined();
});

test("the next tick reuses the computed predicate of a three-state controller", () => {
  const source = `device dial: LogicDial at d0
    device heater: WallHeater at d1
    device display: ConsoleLED5 at d2
    fn main(previous: num = 1) {
      let x = dial.Setting
      let level = if x < 20 { 2 } else if previous == 2 and x < 30 { 2 } else if x > 40 { 0 } else { 1 }
      heater.On <- level == 2
      display.Setting <- level
      yield
      main(level)
    }`;
  const { code } = compile(source);
  expect(differentialTest(source, code, 600, 215, true)).toBeUndefined();
  expect(code).not.toMatch(/^seq .* 2$/m);
});

test("mixed strict and inclusive bounds select a threshold before comparison", () => {
  const source = readFileSync("bench/programs/generator.solder", "utf8");
  const { code, lines } = compile(source);
  expect(differentialTest(source, code, 1200, 351, true)).toBeUndefined();
  const battery = makeDevice("StructureBattery");
  const generator = makeDevice("StructureSolidFuelGenerator");
  const world = new World([battery, generator], [], makeDevice("StructureCircuitHousing"));
  const machine = new Ic10Machine(code, world);
  for (const [ratio, on] of [[0.2, 0], [0.19999999999999998, 1], [0.9, 1], [0.9000000000000001, 0]] as const) {
    battery.values.set(game.logicTypes.Ratio ?? -1, ratio);
    machine.tick();
    expect(machine.error).toBeUndefined();
    expect(generator.values.get(game.logicTypes.On ?? -1)).toBe(on);
  }
  expect(lines).toBeLessThanOrEqual(6);
});

test("a select can discard a masked value in its fallback expression", () => {
  const source = `device dial: LogicDial at d0
    device display: ConsoleLED5 at d1
    device button: LogicSwitch at d2
    fn main() {
      let enabled = button.Open
      let level = if enabled { 2 } else if dial.Setting > 30 { 1 } else { 0 }
      display.Setting <- if enabled { 5 } else if level == 0 { 2 } else { 0 }
      yield
      main()
    }`;
  const { code, lines } = compile(source);
  expect(differentialTest(source, code, 120, 71, true)).toBeUndefined();
  expect(lines).toBeLessThanOrEqual(8);
});

test("a known outer condition simplifies the condition of a nested select", () => {
  const func = new Func();
  const flag = func.newVar();
  const other = func.newVar();
  const state = func.newVar();
  const fallback = func.newVar();
  const color = func.newVar();
  const block = func.newBlock([flag, other]);
  block.insts = [
    { k: "op", op: "select", dst: state, args: [vref(flag), konst(2), vref(other)] },
    { k: "op", op: "select", dst: fallback, args: [vref(state), konst(0), konst(2)] },
    { k: "op", op: "select", dst: color, args: [vref(flag), konst(5), vref(fallback)] },
    { k: "put", dev: { k: "self" }, addr: konst(0), value: vref(color) },
  ];
  foldConstants(func);
  eliminateDeadCode(func);
  expect(block.insts).toHaveLength(3);
  expect(block.insts[0]).toMatchObject({ args: [vref(other), konst(0), konst(2)] });
});

test("an inverted shared test can gate a boolean without another comparison", () => {
  const source = `device sensor: GasSensor at d0
    device heater: WallHeater at d1
    device light: WallLight at d2
    fn main() {
      let alarm = sensor.Pressure < 50
      heater.On <- if alarm { false } else { sensor.Temperature < 290 }
      light.On <- alarm
      yield
      main()
    }`;
  const { code, lines } = compile(source);
  expect(differentialTest(source, code, 120, 471, true)).toBeUndefined();
  expect(lines).toBeLessThanOrEqual(9);
});

test("signed controller states can clamp the active state between the two possible outputs", () => {
  const source = readFileSync("bench/programs/thermostat.solder", "utf8");
  const { code, lines } = compile(source);
  expect(differentialTest(source, code, 1200, 315, true)).toBeUndefined();
  expect(lines).toBeLessThanOrEqual(16);
});
