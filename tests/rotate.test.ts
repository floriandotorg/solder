import { expect, test } from "bun:test";
import { compile } from "../src/compiler";
import { differentialTest } from "../src/interp/harness";

const PEAKS = (update: string, shown: string, next: string): string => `device sensor: GasSensor at d0
device display: ConsoleLED5 at d1
fn main(k: num = 0) {
  self.mem(k) <- sensor.Temperature
  [0, 1, 2, 3, 4].forEach(fn(i) => {
    ${update}
  })
  display.Setting <- ${shown}
  yield
  main(${next})
}`;

const passes = (source: string, code: string, level: 1 | 2): void => {
  for (let seed = 1; seed <= 6; ++seed) {
    expect(differentialTest(source, code, 400, seed * 104729, seed > 1 ? true : "cold", seed % 3 === 0, level === 2 ? "game" : "strict")).toBeUndefined();
  }
};

test("independent iterations run in rotated order so the cell read back afterwards is still in a register", () => {
  const source = PEAKS("self.mem(10 + i) <- max(self.mem(i), self.mem(10 + i))", "self.mem(10 + k)", "(k + 1) % 5");
  for (const level of [1, 2] as const) {
    const { code } = compile(source, { level });
    expect(code.split("\n").length).toBe(15);
    expect(code).toMatch(/^move sp r0\nselect sp sp sp 5$/m);
    expect(code).toMatch(/^bne sp r0 4\ns d1 Setting r1$/m);
    expect(code).not.toMatch(/get r\d+ db r0/);
    passes(source, code, level);
  }
});

test("iterations are not rotated when they depend on each other or the read-back index is not provably in range", () => {
  const chained = PEAKS("self.mem(11 + i) <- self.mem(10 + i) + self.mem(i)", "self.mem(11 + k)", "(k + 1) % 5");
  const unbounded = PEAKS("self.mem(10 + i) <- max(self.mem(i), self.mem(10 + i))", "self.mem(10 + k)", "clamp(floor(sensor.Pressure), 0, 4)");
  for (const source of [chained, unbounded]) {
    for (const level of [1, 2] as const) {
      const { code } = compile(source, { level });
      expect(code).not.toContain("select sp sp sp");
      expect(code).toMatch(/get r\d+ db r\d+\ns d1 Setting/);
      passes(source, code, level);
    }
  }
});
