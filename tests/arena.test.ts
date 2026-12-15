import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { joinPauses, render, type LInst } from "../src/backend/emit";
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
  expect(lines).toBeLessThanOrEqual(18);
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

test("a pause in front of a loop branch joins the branch and reuses a pausing jump", () => {
  const source = benchmark("alarm");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(13);
  for (const seed of [1, 31337, 104729]) {
    expect(differentialTest(source, code, 600, seed, true)).toBeUndefined();
  }
  expect(differentialTest(source, code, 600, 15485863, true, true)).toBeUndefined();
});

test("joining pauses keeps every path through the loop exit at two pauses", () => {
  const jump = (label: number, yieldFirst: boolean, labels: number[] = []): LInst => ({ op: "j", ops: [], target: { label, yieldFirst }, labels });
  const pause = (labels: number[] = []): LInst => ({ op: "yield", ops: [], labels });
  const code: LInst[] = [
    { op: "l", ops: [reg(0), { k: "d", text: "d0" }, { k: "d", text: "Pressure" }], labels: [1] },
    { op: "blt", ops: [reg(0), num(50)], target: { label: 2, yieldFirst: false }, labels: [] },
    jump(4, true),
    { op: "s", ops: [{ k: "d", text: "d1" }, { k: "d", text: "On" }, num(1)], labels: [2] },
    pause(),
    { op: "add", ops: [reg(1), reg(1), num(1)], labels: [] },
    { op: "blt", ops: [reg(1), num(6)], target: { label: 2, yieldFirst: false }, labels: [] },
    pause(),
    jump(1, false, [4]),
  ];
  expect(render(joinPauses(code), new Map())).toEqual([
    "l r0 d0 Pressure", "blt r0 50 3", "j -7", "s d1 On 1", "add r1 r1 1", "blt r1 6 -3", "j -2", "j 0",
  ]);
  const referenced = code.map((inst, n) => n === 7 ? pause([9]) : inst);
  expect(joinPauses([...referenced, jump(9, false)])).toHaveLength(10);
  const stored = code.map((inst, n): LInst => n === 5 ? { op: "push", ops: [reg(1)], labels: [] } : inst);
  expect(joinPauses(stored)).toHaveLength(9);
});

test("a final sample at the wrapped counter value joins a circular loop", () => {
  const source = readFileSync("bench/sequences/softstart.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(6);
  expect(code.split("\n").slice(0, 2)).toEqual(["add sp sp 0.125", "mod sp sp 7.625"]);
  for (const seed of [1, 31337, 104729]) {
    expect(differentialTest(source, code, 600, seed, true)).toBeUndefined();
  }
  const other = source.replace("pump.Setting <- 0", "pump.Setting <- 1");
  const kept = compile(other);
  expect(kept.code).toMatch(/^select r\d+ sp r\d+ 1$/m);
  expect(differentialTest(other, kept.code, 600, 7, true)).toBeUndefined();
});

test("a ramp that rises from one step and falls back wraps the pointer and takes a minimum", () => {
  const source = readFileSync("bench/sequences/dimmer.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(9);
  expect(code).toMatch(/^sub r\d+ 0.96875 sp\nmin r\d+ r\d+ sp$/m);
  for (const seed of [1, 31337, 104729]) {
    expect(differentialTest(source, code, 600, seed, true)).toBeUndefined();
  }
  expect(differentialTest(source, code, 600, 15485863, true, true)).toBeUndefined();
  const offset = source.replaceAll("n / 32", "(n + 1) / 32");
  const kept = compile(offset);
  expect(kept.code).toContain("abs");
  expect(differentialTest(offset, kept.code, 600, 7, true)).toBeUndefined();
});

test("a final tick of constant writes becomes the wrapped pass of a circular loop", () => {
  const source = readFileSync("bench/sequences/thermal.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(9);
  expect(code).toMatch(/^select r\d+ sp r\d+ 0$/m);
  for (const seed of [1, 31337, 104729]) {
    expect(differentialTest(source, code, 600, seed, true)).toBeUndefined();
  }
  expect(differentialTest(source, code, 600, 15485863, true, true)).toBeUndefined();
  const partial = readFileSync("bench/sequences/valves.solder", "utf8");
  const kept = compile(partial);
  expect(kept.code).not.toContain("mod");
  expect(differentialTest(partial, kept.code, 600, 7, true)).toBeUndefined();
});

test("a second loop counts the filled pointer back down instead of using its own counter", () => {
  const source = benchmark("playback");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(12);
  expect(code).toMatch(/^sub r\d+ 12 sp$/m);
  expect(code).not.toContain("move");
  for (const seed of [1, 31337, 104729]) {
    expect(differentialTest(source, code, 600, seed, true)).toBeUndefined();
  }
  const shorter = source.replace("samples.forEach(fn(n) => {\n    display", "[0, 1, 2, 3, 4, 5].forEach(fn(n) => {\n    display");
  expect(shorter).not.toBe(source);
  expect(differentialTest(shorter, compile(shorter).code, 600, 7, true)).toBeUndefined();
});

test("a power of two of a wrapping counter is kept as a doubling state", () => {
  for (const [name, limit, wrap] of [["bitwalk", 8, "16777215|bge r\\d+ 16777216 0"], ["gain", 7, "2147483646|bge r\\d+ 2147483648 0"]] as const) {
    const source = readFileSync(`bench/sequences/${name}.solder`, "utf8");
    const { code, lines } = compile(source);
    expect(lines).toBeLessThanOrEqual(limit);
    expect(code).toMatch(/^mul r\d+ r\d+ 2$/m);
    expect(code).toMatch(new RegExp(`^(mod r\\d+ r\\d+ ${wrap})$`, "m"));
    expect(code.split("\n").at(-1)).toBe("j -1");
    for (const seed of [1, 31337, 104729]) {
      expect(differentialTest(source, code, 600, seed, true)).toBeUndefined();
    }
    expect(differentialTest(source, code, 600, 15485863, true, true)).toBeUndefined();
  }
});

test("a loop that fills one tick wraps its counter and pauses with a branch to the next line", () => {
  for (const [path, limit] of [
    ["arena/atmosphere", 12], ["arena/battery", 10], ["arena/conveyors", 12], ["arena/dashboard", 13], ["arena/irrigation", 14],
    ["controllers/telemetry", 12], ["controllers/zones", 13], ["controllers/levels", 9],
  ] as const) {
    const source = readFileSync(`bench/${path}.solder`, "utf8");
    const { code, lines } = compile(source);
    const assembly = code.split("\n");
    expect(lines).toBeLessThanOrEqual(limit);
    expect(assembly.at(-2)).toBe(`beqz sp -${lines - 1}`);
    expect(assembly.at(-1)).toBe("j 0");
    for (const seed of [1, 31337, 104729]) {
      expect(differentialTest(source, code, 300, seed, true)).toBeUndefined();
    }
    expect(differentialTest(source, code, 300, 15485863, true, true)).toBeUndefined();
  }
}, 60000);

test("a loop too long to repeat within one tick keeps its own pause", () => {
  const source = workload("irrigation").replace("[a, b, c, d, e, f].forEach(update)", "[a, b, c, d, e, f, a, b, c, d, e, f].forEach(update)");
  const { code } = compile(source);
  expect(differentialTest(source, code, 300, 5, true)).toBeUndefined();
});

test("a loop that is only entered by a branch takes its counter start from the link register", () => {
  const source = benchmark("alarm");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(12);
  expect(code).toMatch(/^bltal r\d+ 50 \d+$/m);
  expect(code).toMatch(/^add ra ra 1$/m);
  for (const seed of [1, 31337, 104729]) {
    expect(differentialTest(source, code, 600, seed, true)).toBeUndefined();
  }
  expect(differentialTest(source, code, 600, 15485863, true, true)).toBeUndefined();
});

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
  const source = `device battery: Battery at d0
    device generator: SolidFuelGenerator at d1
    fn main(running: bool = false) {
      let ratio = battery.Ratio
      let next = ratio < 0.2 or (running and ratio <= 0.9)
      generator.On <- next
      yield
      main(next)
    }`;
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

test("a NaN reading keeps the generator in its current state", () => {
  const source = readFileSync("bench/programs/generator.solder", "utf8");
  const { code, lines } = compile(source);
  expect(differentialTest(source, code, 1200, 351, true, true)).toBeUndefined();
  const battery = makeDevice("StructureBattery");
  const generator = makeDevice("StructureSolidFuelGenerator");
  const machine = new Ic10Machine(code, new World([battery, generator], [], makeDevice("StructureCircuitHousing")));
  for (const [ratio, on] of [[0.1, 1], [NaN, 1], [0.5, 1], [0.95, 0], [NaN, 0], [0.5, 0]] as const) {
    battery.values.set(game.logicTypes.Ratio ?? -1, ratio);
    machine.tick();
    expect(machine.error).toBeUndefined();
    expect(generator.values.get(game.logicTypes.On ?? -1)).toBe(on);
  }
  expect(lines).toBeLessThanOrEqual(8);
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

test("contiguous low masks after a constant shift use a single field extraction", () => {
  const source = readFileSync("bench/workloads/unpack.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(11);
  expect(code).toContain("ext ");
  expect(differentialTest(source, code, 300, 749, true)).toBeUndefined();
  for (const [shift, mask] of [[4, 15], [52, 1], [52, 3], [3, 5], [63, 1]]) {
    const sample = source.replace(">> bit) & 1", `>> ${shift}) & ${mask}`);
    expect(differentialTest(sample, compile(sample).code, 100, 92, true)).toBeUndefined();
  }
});

test("arena catches a wrong sleep duration before the validation window ends", () => {
  const source = "fn main() { yield sleep 1000 main() }";
  expect(differentialTest(source, "yield\nsleep 999\nj 0", 2, 123, true)?.tick).toBe(2);
  expect(differentialTest(source, compile(source).code, 5, 123, true)).toBeUndefined();
});

test("an initial sleep can pause before any other work", () => {
  const source = "fn main() { sleep 1 self.mem(0) <- 42 main() }";
  expect(differentialTest(source, compile(source).code, 10, 123, true)).toBeUndefined();
});

test("floor division can shift a bounded counter but preserves fractional inputs", () => {
  const source = readFileSync("bench/controllers/downsample.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(20);
  expect(code).toMatch(/^(sra|and) r\d+ r\d+ (1|30)$/m);
  expect(differentialTest(source, code, 120, 918, true)).toBeUndefined();
  const varying = source.replace("self.mem(24 + floor(n / 2))", "floor(sensor.Temperature / 2)");
  expect(compile(varying).code).toContain("floor ");
  expect(differentialTest(varying, compile(varying).code, 120, 918, true)).toBeUndefined();
});

test("single bits stay boolean through distinct stack slots until an alias intervenes", () => {
  const source = benchmark("unpack");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(10);
  expect(code).not.toContain("seq ");
  expect(differentialTest(source, code, 120, 194, true)).toBeUndefined();
  const alias = source.replace("light.On <-", "self.mem(clamp(round(input.Setting), 3, 5)) <- 2\n  light.On <-");
  expect(differentialTest(alias, compile(alias).code, 120, 194, true)).toBeUndefined();
});

test("one-based fractional ramps increment before use and wrap after the last sample", () => {
  for (const [name, limit] of [["mixing", 8], ["oxygen", 9]] as const) {
    const source = sequence(name);
    const { code, lines } = compile(source);
    expect(lines).toBeLessThanOrEqual(limit);
    expect(code).toStartWith("add sp sp ");
    expect(differentialTest(source, code, 120, 795, true)).toBeUndefined();
  }
  const offset = sequence("mixing").replace("n + 1", "n + 2");
  expect(differentialTest(offset, compile(offset).code, 120, 795, true)).toBeUndefined();
});

test("independent reductions can pop an entire record in reverse", () => {
  const source = readFileSync("bench/controllers/downsample.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(19);
  expect(code.match(/^pop /gm)).toHaveLength(2);
  expect(differentialTest(source, code, 120, 738, true)).toBeUndefined();
  for (const variant of [
    source.replace("(a + b)", "(a - b)"),
    source.replace("24 + i", "3 + i"),
    source.replace("24 + i", "i").replace("2 * i + 1", "2 * i + 2"),
  ]) {
    expect(differentialTest(variant, compile(variant).code, 120, 821, true)).toBeUndefined();
  }
});

test("signed hysteresis preserves all three modes on missing or extreme readings", () => {
  const source = readFileSync("bench/programs/thermostat.solder", "utf8");
  const { code, lines } = compile(source);
  const temperature = game.logicTypes.Temperature;
  const on = game.logicTypes.On;
  if (temperature === undefined || on === undefined) {
    throw new Error("Missing device properties");
  }
  for (const start of [280, 293.15, 310]) {
    for (const value of [-Infinity, 290.15, 293.15, 296.15, Infinity, NaN]) {
      const room = makeDevice("StructureGasSensor");
      const heater = makeDevice("StructureWallHeater");
      const cooler = makeDevice("StructureWallCooler");
      const machine = new Ic10Machine(code, new World([room, heater, cooler], [], makeDevice("StructureCircuitHousing")));
      for (const reading of [start, value]) {
        room.values.set(temperature, reading);
        machine.tick();
        expect(machine.error).toBeUndefined();
      }
      const heat = start === 280 ? !(value >= 293.15) : start === 293.15 && value < 290.15;
      const cool = start === 310 ? !(value <= 293.15) : start === 293.15 && value > 296.15;
      expect(heater.values.get(on)).toBe(Number(heat));
      expect(cooler.values.get(on)).toBe(Number(cool));
    }
  }
  expect(lines).toBeLessThanOrEqual(15);
});

test("arena supplies devices declared by reference ID and observes their writes", () => {
  const source = "device remote: LogicMemory id 4242\nfn main() { remote.Setting <- 17 }";
  expect(differentialTest(source, compile(source).code, 1, 123, true)).toBeUndefined();
  expect(differentialTest(source, "sd 4242 Setting 16", 1, 123, true)?.tick).toBe(1);
});

test("arena varies sorter classes and housing input controls", () => {
  const sorter = readFileSync("examples/sortclass.solder", "utf8");
  expect(differentialTest(sorter, "s d0 Output 0\nyield\nj 0", 120, 728, true)).toBeDefined();
  const housing = "fn main() { self.mem(0) <- self.Setting yield main() }";
  expect(differentialTest(housing, "put db 0 0\nyield\nj 0", 120, 231, true)).toBeDefined();
});

test("all readings above a common threshold need only one comparison", () => {
  const source = readFileSync("examples/arrays.solder", "utf8");
  for (const op of [">", ">=", "<", "<="]) {
    const sample = source.replace("p > 50", `p ${op} 50`);
    const { code, lines } = compile(sample);
    expect(lines).toBeLessThanOrEqual(38);
    expect(code.match(/ 50$/gm)).toHaveLength(1);
    expect(differentialTest(sample, code, 120, 194, true)).toBeUndefined();
  }
});

test("filtering and summing consecutive pin readings share one loop", () => {
  const source = readFileSync("examples/arrays.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(31);
  expect(code).toMatch(/l r\d+ dr\d+ Pressure/);
  expect(differentialTest(source, code, 600, 538, true)).toBeUndefined();
  const extra = source.replace("display.Setting <- next.average()", "display.Setting <- next.average() - a.Pressure");
  expect(differentialTest(extra, compile(extra).code, 600, 137, true)).toBeUndefined();
});

test("an empty filtered average can divide by one only with a zero fallback", () => {
  const source = readFileSync("examples/arrays.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(30);
  expect(code).toMatch(/max r\d+ r\d+ 1/);
  for (const fallback of [0, 7]) {
    const sample = source.replace("p > 1", "p > 2000").replace("else { 0 }", `else { ${fallback} }`);
    expect(differentialTest(sample, compile(sample).code, 120, 71, true)).toBeUndefined();
  }
});

test("struct transitions share the increment, the reset condition and the inverted counter comparison", () => {
  const source = readFileSync("examples/structs.solder", "utf8");
  const { code, lines } = compile(source);
  expect(code.match(/^add \S+ \S+ 1$/gm)).toHaveLength(1);
  expect(lines).toBeLessThanOrEqual(17);
  for (const seed of [855, 344, 248]) {
    expect(differentialTest(source, code, 1200, seed, true)).toBeUndefined();
  }
}, 20000);

test("a wrapped clock needs only one modulo when every incoming value is in range", () => {
  const source = readFileSync("examples/library.solder", "utf8");
  const { code, lines } = compile(source);
  expect(code.match(/^mod /gm)).toHaveLength(1);
  expect(lines).toBeLessThanOrEqual(20);
  expect(differentialTest(source, code, 3700, 781, true)).toBeUndefined();
  for (const sample of [
    source.replace("tick: num = 0", "tick: num = 1800"),
    source.replace("tick: num = 0", "tick: num = -1"),
    source.replace("% 1800", "% 2000"),
    source.replace("tick + 1", "tick - 0.00000000000001"),
  ]) {
    expect(differentialTest(sample, compile(sample).code, 2100, 781, true)).toBeUndefined();
  }
});

test("arena samples both occupied and empty slots", () => {
  const source = "device sorter: Sorter at d0\nfn main() { sorter.Output <- if sorter.slot(0).Occupied { 1 } else { 0 } yield main() }";
  for (const value of [0, 1]) {
    expect(differentialTest(source, `s d0 Output ${value}\nyield\nj 0`, 80, 872, true)).toBeDefined();
  }
});

test("two-sided range tests compare with the clamped reading", () => {
  const temperature = game.logicTypes.Temperature;
  const on = game.logicTypes.On;
  if (temperature === undefined || on === undefined) {
    throw new Error("Missing range test properties");
  }
  for (const lower of [">", ">="]) {
    for (const upper of ["<", "<="]) {
      const source = `device a: GasSensor at d0
device b: WallHeater at d1
fn main() {
  let x = a.Temperature
  b.On <- x ${lower} 50 and x ${upper} 130
  yield
  main()
}`;
      const { code, lines } = compile(source);
      expect(lines).toBeLessThanOrEqual(6);
      const sensor = makeDevice("StructureGasSensor");
      const heater = makeDevice("StructureWallHeater");
      const machine = new Ic10Machine(code, new World([sensor, heater], [], makeDevice("StructureCircuitHousing")));
      for (const x of [-Infinity, 49.99999999999999, 50, 50.00000000000001, 100, 129.99999999999997, 130, 130.00000000000003, Infinity, NaN]) {
        sensor.values.set(temperature, x);
        machine.tick();
        expect(machine.error).toBeUndefined();
        expect(heater.values.get(on)).toBe(Number((lower === ">" ? x > 50 : x >= 50) && (upper === "<" ? x < 130 : x <= 130)));
      }
    }
  }
});

test("a store sunk below a branch writes the branch condition", () => {
  const source = readFileSync("examples/counter.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(13);
  expect(code).toMatch(/s d2 On r\d+/);
  for (const special of [false, true]) {
    expect(differentialTest(source, code, 600, 7919, true, special)).toBeUndefined();
  }
});

test("a range check inside a longer conjunction still becomes a clamp", () => {
  const source = workload("atmosphere");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(13);
  expect(code).toMatch(/clamp r\d+ r\d+ 16\.0+\d+ 29\.9+\d+\nseq /);
  for (const special of [false, true]) {
    expect(differentialTest(source, code, 600, 7919, true, special)).toBeUndefined();
  }
}, 30000);

test("a select on an inverted flag swaps its arms instead", () => {
  const source = readFileSync("bench/programs/base.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(33);
  for (const special of [false, true]) {
    expect(differentialTest(source, code, 600, 7919, true, special)).toBeUndefined();
  }
}, 120000);

test("an increment shared by non-sibling branches moves above them", () => {
  const source = readFileSync("examples/features.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(43);
  expect(code.match(/add r\d+ r\d+ 1\n(?!add)/g)?.length).toBe(2);
  for (const special of [false, true]) {
    expect(differentialTest(source, code, 600, 7919, true, special)).toBeUndefined();
  }
}, 120000);
