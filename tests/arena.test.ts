import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { LInst } from "../src/backend/emit";
import { rollLoops } from "../src/backend/loops";
import { num, reg } from "../src/backend/mir";
import { compile } from "../src/compiler";
import { differentialTest } from "../src/interp/harness";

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
  expect(rollLoops(matching, alloc)).toHaveLength(6);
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
