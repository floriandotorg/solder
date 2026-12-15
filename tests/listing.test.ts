import { expect, test } from "bun:test";
import { sameBehaviour, type Knowledge } from "../src/backend/replay";
import { compile } from "../src/compiler";
import { differentialTest } from "../src/interp/harness";

const agrees = (source: string, code: string, level: 1 | 2): void => {
  for (let seed = 1; seed <= 6; ++seed) {
    expect(differentialTest(source, code, 500, seed * 7919, seed > 1, seed % 3 === 0, level === 2 ? "game" : "strict")).toBeUndefined();
  }
};

const both = (source: string): [string, string] => {
  const strict = compile(source).code;
  const game = compile(source, { level: 2 }).code;
  agrees(source, strict, 1);
  agrees(source, game, 2);
  return [strict, game];
};

const lines = (code: string): number => code.split("\n").length;

const sweep = (sensor: string): string => `device air: ${sensor} at d0
device vent: WallLight at d1

fn main() {
  range(20).forEach(fn(n) => {
    vent.On <- air.Pressure < 100 + n * 2
    yield
  })
  vent.On <- false
  yield
  main()
}`;

test("a counter that only feeds a threshold holds the threshold itself when the reading is never negative", () => {
  const [strict, game] = both(sweep("GasSensor"));
  expect(game).toContain("max sp sp 98");
  expect(game).not.toContain("select");
  expect(lines(game)).toBe(lines(strict) - 1);
});

test("the threshold counter keeps its guard for readings without a known range", () => {
  const [strict, game] = both(sweep("GasTankStorage"));
  expect(game).not.toContain("max sp sp");
  expect(game).toBe(strict);
});

const PANELS = `device a: ConsoleLED5 at d0
device b: ConsoleLED5 at d1
device c: ConsoleLED5 at d2
device d: ConsoleLED5 at d3

fn show(panel: ConsoleLED5, n: num) {
  let level = self.mem(n)
  panel.On <- level > 3
  panel.Setting <- level * 2 + 1
}

fn main() {
  [a, b, c, d].forEach(show)
  yield
  main()
}`;

test("a wrapping read cursor over memory pops downwards when devices may be written in any order", () => {
  const [strict, game] = both(PANELS);
  expect(game).toContain("select sp sp sp 4\npop r0");
  expect(strict).toContain("get r0 db sp");
  expect(strict).not.toContain("pop");
  expect(lines(game)).toBeLessThan(lines(strict) - 1);
});

const zones = (limits: number[]): string => `device a: GasSensor at d0
device fa: WallLight at d1
device b: GasSensor at d2
device fb: WallLight at d3
device c: GasSensor at d4
device fc: WallLight at d5

fn watch(room: GasSensor, light: WallLight, limit: num) {
  light.On <- room.Pressure > limit and room.Temperature < 300
}

fn main() {
  watch(a, fa, ${limits[0]})
  watch(b, fb, ${limits[1]})
  watch(c, fc, ${limits[2]})
  yield
  main()
}`;

test("a loop counter walks spaced values with one ext step and derives the pins from ext tables", () => {
  const [strict, game] = both(zones([101, 104, 107]));
  for (const code of [strict, game]) {
    expect(code).toContain("ext sp 51 sp 3");
    expect(code).toContain("add r3 sp 101");
    expect(code).not.toContain("mod sp");
  }
  expect(lines(strict)).toBe(11);
});

test("a loop counter keeps add and mod when the per iteration values are not whole steps apart", () => {
  const [strict] = both(zones([101, 102.5, 104]));
  expect(strict).not.toContain("ext sp");
  expect(strict).toContain("mod sp sp");
});

const ramp = (rates: number[]): string => `device pump: VolumePump at d0
device air: GasSensor at d1

fn main() {
  [${rates.join(", ")}].forEach(fn(rate, n) => {
    pump.Setting <- rate
    yield
    self.mem(n) <- air.Temperature
  })
  pump.Setting <- 0
  yield
  main()
}`;

test("clamped pump rates become one constant and the loop pauses in its back branch", () => {
  const [strict, game] = both(ramp([12, 24, 36, 48, 60, 72]));
  expect(game).toContain("s d0 Setting 10");
  expect(game).toMatch(/^j \d+$/m);
  expect(game).toMatch(/^blt sp 6 -\d+$/m);
  expect(game).not.toContain("yield");
  expect(lines(game)).toBe(lines(strict) - 1);
});

test("pump rates inside the clamp range keep one write per tick", () => {
  const [, game] = both(ramp([2, 4, 6, 8, 9, 7]));
  expect(game).not.toContain("Setting 10");
});

const knowing = (overrides: Partial<Knowledge> = {}): Knowledge => ({ facts: new Map(), limits: new Map(), ...overrides });

test("the listing replay rejects stale reads, unknown ranges and visible overwrites", () => {
  const fresh = ["l r0 d0 Pressure", "s d1 Setting r0", "yield", "j 0"];
  const stale = ["l r0 d0 Pressure", "s d1 Setting r0", "yield", "j 1"];
  expect(sameBehaviour(fresh, fresh, knowing())).toBe(true);
  expect(sameBehaviour(fresh, stale, knowing())).toBe(false);
  const guarded = ["l r0 d0 Temperature", "slt r0 r0 0", "s d1 On r0", "yield", "j 0"];
  const silent = ["s d1 On 0", "yield", "j 0"];
  expect(sameBehaviour(guarded, silent, knowing())).toBe(false);
  expect(sameBehaviour(guarded, silent, knowing({ facts: new Map([["d0 Temperature", "positive"]]) }))).toBe(true);
  const once = ["s d0 Setting 5", "yield", "s d0 Setting 0", "yield", "j 0"];
  const same = ["s d0 Setting 5", "yield", "s d0 Setting 5", "s d0 Setting 0", "yield", "j 0"];
  const other = ["s d0 Setting 5", "yield", "s d0 Setting 3", "s d0 Setting 0", "yield", "j 0"];
  expect(sameBehaviour(once, same, knowing())).toBe(false);
  expect(sameBehaviour(once, same, knowing({ overwrites: true }))).toBe(true);
  expect(sameBehaviour(once, other, knowing({ overwrites: true }))).toBe(false);
});
