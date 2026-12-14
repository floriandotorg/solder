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

test("paired history buffers share a balanced stack pointer across reverse playback", () => {
  const source = readFileSync("bench/stress/heatmap.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(30);
  expect(code).not.toContain("move sp");
  expect(differentialTest(source, code, 1100, 123, true)).toBeUndefined();
}, 20000);

for (const name of ["blender", "flowmeter", "greenhouse", "loadtest", "tracker"]) {
  test(`reconstructs the sampled formula and preserves two cycles for ${name}`, () => {
    const source = readFileSync(`bench/profiles/${name}.solder`, "utf8");
    const { code, lines } = compile(source);
    expect(lines).toBeLessThanOrEqual(game.limits.lines);
    expect(differentialTest(source, code, 1100, 1741, true)).toBeUndefined();
  }, 20000);
}

test("the repeated formula stays inside the same iteration as its sensor reads", () => {
  const source = readFileSync("bench/profiles/flowmeter.solder", "utf8");
  const { code } = compile(source);
  expect(code.match(/^sqrt /gm)).toHaveLength(1);
}, 20000);

test("cold start validation catches incorrect logic that depends on empty history", () => {
  const source = "fn main() { self.mem(1) <- 1 }";
  const code = "get r0 db 0\nsnez r0 r0\nput db 1 r0";
  expect(differentialTest(source, code, 1, 123, true)).toBeUndefined();
  expect(differentialTest(source, code, 1, 123, "cold")?.tick).toBe(1);
});

test("constant address formulas roll into pushes while nonlinear values stay in the loop", () => {
  for (const name of ["blender", "flowmeter", "tracker", "greenhouse"]) {
    const source = readFileSync(`bench/profiles/${name}.solder`, "utf8");
    const { code } = compile(source);
    expect(code.match(/^push /gm) ?? []).toHaveLength(name === "greenhouse" ? 2 : 1);
    expect(differentialTest(source, code, 1100, 946, true)).toBeUndefined();
  }
}, 30000);

test("quadratic targets can use the paired log pointer as their input", () => {
  const source = readFileSync("bench/stress/curing.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(25);
  expect(code).toMatch(/mul r\d+ sp sp/);
  expect(differentialTest(source, code, 1100, 733, true)).toBeUndefined();
}, 20000);

test("paired history folds the sample stride into the angle divisor exactly", () => {
  const source = readFileSync("bench/profiles/greenhouse.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(33);
  expect(code).toMatch(/div r\d+ sp 76.4/);
  expect(differentialTest(source, code, 1100, 966, true)).toBeUndefined();
}, 20000);

for (const name of ["dosing", "gradient", "leak", "panels"]) {
  test(`short nonlinear samples form a loop for ${name}`, () => {
    const source = readFileSync(`bench/curves/${name}.solder`, "utf8");
    const { code, lines } = compile(source);
    expect(lines).toBeLessThan(30);
    expect(differentialTest(source, code, 600, 739, true)).toBeUndefined();
  });
}

test("keeping repeated sensor reads can avoid peeling the ends of a loop", () => {
  for (const name of ["dosing", "gradient"]) {
    const source = readFileSync(`bench/curves/${name}.solder`, "utf8");
    const { code, lines } = compile(source);
    expect(lines).toBeLessThanOrEqual(name === "dosing" ? 16 : 20);
    expect(differentialTest(source, code, 600, 263, true)).toBeUndefined();
  }
});

test("the last sensor read keeps the same register when loop inputs expire", () => {
  const source = readFileSync("bench/curves/gradient.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(13);
  expect(code.match(/^sleep /gm)).toHaveLength(1);
  expect(differentialTest(source, code, 600, 139, true)).toBeUndefined();
});

test("an earlier push lets a negated one-based sample divide the pointer by the negated divisor", () => {
  const source = readFileSync("bench/curves/leak.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(15);
  expect(code).toMatch(/div r\d+ sp -60/);
  for (const seed of [483, 104729]) {
    expect(differentialTest(source, code, 600, seed, true)).toBeUndefined();
  }
  expect(differentialTest(source, code, 600, 15485863, true, true)).toBeUndefined();
});

test("negating a one-based sample folds the index offset into subtraction", () => {
  const source = readFileSync("bench/curves/leak.solder", "utf8").replace("exp(-n / 60)", "exp(-n / start)");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(16);
  expect(code).toMatch(/sub r\d+ 0 sp|sub r\d+ -1 sp/);
  expect(differentialTest(source, code, 600, 483, true)).toBeUndefined();
});

test("validation detects an early halt even if no further writes were expected", () => {
  const source = "fn main() { yield yield yield }";
  expect(differentialTest(source, "yield", 4, 33, true)?.tick).toBe(2);
  expect(differentialTest(source, compile(source).code, 4, 33, true)).toBeUndefined();
});

test("a scaled share between zero and one is interpolated in one instruction", () => {
  const source = readFileSync("bench/profiles/greenhouse.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(26);
  expect(code).toMatch(/^lerp r\d+ 288 300 r\d+$/m);
  expect(code).not.toMatch(/^max /m);
  for (const seed of [966, 104729]) {
    expect(differentialTest(source, code, 1100, seed, true)).toBeUndefined();
  }
  expect(differentialTest(source, code, 1100, 15485863, true, true)).toBeUndefined();
}, 60000);
