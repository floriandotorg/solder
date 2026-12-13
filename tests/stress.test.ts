import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { compile } from "../src/compiler";
import { game } from "../src/game";
import { differentialTest } from "../src/interp/harness";

for (const name of ["curing", "dispatch", "heatmap", "pumpcurve", "solarlog"]) {
  test(`oversized controller fits and restarts correctly for ${name}`, () => {
    const source = readFileSync(`bench/stress/${name}.solder`, "utf8");
    const { code, lines } = compile(source);
    expect(lines).toBeLessThanOrEqual(game.limits.lines);
    expect(differentialTest(source, code, 1100, 7561, true)).toBeUndefined();
  }, 20000);
}

test("a long non-pausing stream never gains a loop that violates the tick budget", () => {
  const source = "fn main() { range(256).forEach(fn(n) => { self.mem(n) <- n }) }";
  expect(compile(source).lines).toBeGreaterThan(game.limits.lines);
});

test("validation rejects extra ticks after a finite source has finished", () => {
  const source = "fn main() { self.mem(4) <- 3 }";
  expect(differentialTest(source, "put db 4 3\nyield\nj 1", 2, 1, true)?.tick).toBe(1);
});

test("circular stack counters wrap with derived values but reset independent state", () => {
  const source = readFileSync("bench/sequences/resistance.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(9);
  expect(code).toContain("mod sp sp 25");
  expect(differentialTest(source, code, 120, 371, true)).toBeUndefined();
  const independent = source.replace("current * current", "current * 3 + 5");
  expect(differentialTest(independent, compile(independent).code, 120, 371, true)).toBeUndefined();
});
