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
  expect(rollLoops(matching, alloc)).toHaveLength(7);
  expect(rollLoops([branch(1), ...matching], alloc)).toBeUndefined();
  expect(rollLoops([branch(3), ...matching], alloc)).toBeUndefined();
  expect(rollLoops([...body(0, 1), ...body(1, 2)], alloc)).toBeUndefined();
});
