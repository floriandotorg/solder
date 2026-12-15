import { expect, test } from "bun:test";
import { compile } from "../src/compiler";
import { differentialTest, type Rules } from "../src/interp/harness";

const passes = (source: string, code: string, rules: Rules): void => {
  for (let seed = 1; seed <= 6; ++seed) {
    expect(differentialTest(source, code, 400, seed * 7919, seed > 1 ? true : "cold", seed % 3 === 0, rules)).toBeUndefined();
  }
};

const SWEEP = (final: string): string => `device probe: GasSensor at d0
device fan: WallLight at d1
device dial: ConsoleLED5 at d2
fn main() {
  range(10).forEach(fn(n) => {
    let limit = 50 + n * 2
    fan.On <- probe.Temperature > limit
    dial.Setting <- limit
    yield
  })
  fan.On <- ${final}
  yield
  main()
}`;

test("a constant closing write replays the loop tail with primed registers at level 2", () => {
  const source = SWEEP("false");
  const { code } = compile(source, { level: 2 });
  expect(code.split("\n").length).toBe(9);
  expect(code).toMatch(/^move r\d+ 48\nj -3$/m);
  expect(code).not.toContain("yield");
  passes(source, code, "game");
  const strict = compile(source).code;
  expect(strict.split("\n").length).toBe(11);
  passes(source, strict, "strict");
});

const RAMP = (final: string): string => `device pump: VolumePump at d0
device probe: GasSensor at d1
device lamp: WallLight at d2
fn main() {
  range(12).forEach(fn(n) => {
    pump.Setting <- n * 3 + 1
    yield
    let p = probe.Pressure
    self.mem(n) <- p
    lamp.On <- p > 100
    yield
  })
  ${final}
  yield
  main()
}`;

test("a closing write that matches the loop head re-enters the head with its value primed", () => {
  const source = RAMP("pump.Setting <- 0");
  for (const level of [1, 2] as const) {
    const { code } = compile(source, { level });
    expect(code.split("\n").length).toBe(13);
    expect(code).toMatch(/^beq sp 12 0$/m);
    expect(code).toMatch(/^move r\d+ 0\nj -2$/m);
    passes(source, code, level === 2 ? "game" : "strict");
  }
  const other = RAMP("pump.On <- false");
  const { code } = compile(other, { level: 2 });
  expect(code.split("\n").length).toBe(14);
  expect(code).toContain("s d0 On 0\nyield\nj 0");
  passes(other, code, "game");
});
