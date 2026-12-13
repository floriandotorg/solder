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
