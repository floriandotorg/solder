import { expect, test } from "bun:test";
import { compile } from "../src/compiler";
import { differentialTest } from "../src/interp/harness";
import { Ic10Machine } from "../src/ic10/machine";
import { makeDevice, World } from "../src/ic10/world";
import { game } from "../src/game";

const verified = (source: string): string => {
  const { code } = compile(source, { effort: 30 });
  for (let seed = 1; seed <= 5; ++seed) {
    const divergence = differentialTest(source, code, 300, seed * 31337);
    expect(divergence).toBeUndefined();
  }
  return code;
};

test("wait at the very start falls back to a real yield", () => {
  const code = verified(`
device lever: LogicSwitch at d0
device light: WallLight at d1
fn main() {
  wait lever.Open
  light.On <- true
  wait not lever.Open
  light.On <- false
  main()
}`);
  expect(code.split("\n").some((l) => l === "yield" || /-\d+$/.test(l))).toBe(true);
});

test("halt in the middle and at the end", () => {
  verified(`
device sensor: GasSensor at d0
device light: WallLight at d1
fn main(n: num = 0) {
  if sensor.Pressure > 200 { light.On <- true; halt }
  light.On <- n > 3
  yield
  if n > 10 { light.Lock <- true } else { main(n + 1) }
}`);
});

test("straight-line program without a loop", () => {
  const code = verified(`
device light: WallLight at d0
fn main() {
  light.On <- true
  light.Lock <- true
}`);
  expect(code.split("\n").length).toBe(2);
});

test("sleep, closures over runtime values and tuple matches", () => {
  verified(`
device a: LogicSwitch at d0
device b: LogicSwitch at d1
device display: ConsoleLED5 at d2
fn main() {
  let k = display.Setting
  let add = fn(x) => x + k
  display.Color <- match (a.Open, b.Open) {
    (true, true) => Color.Green,
    (true, false) | (false, true) => Color.Yellow,
    _ => Color.Red,
  }
  display.Setting <- add(1)
  sleep 2
  main()
}`);
});

test("compiled code runs in the emulator against real device rules", () => {
  const { code } = compile(`
device sun: DaylightSensor at d0
devices panels: SolarPanel
fn main() {
  panels.Horizontal <- sun.Horizontal
  panels.Vertical <- 90 - sun.Vertical
  yield
  main()
}`);
  const sun = makeDevice("StructureDaylightSensor", { Horizontal: 123, Vertical: 30 });
  const panels = [makeDevice("StructureSolarPanel"), makeDevice("StructureSolarPanel")];
  const machine = new Ic10Machine(code, new World([sun], panels, makeDevice("StructureCircuitHousing")));
  machine.tick();
  expect(machine.error).toBeUndefined();
  expect(panels.map((p) => p.values.get(game.logicTypes["Vertical"] ?? -1))).toEqual([60, 60]);
  expect(panels.map((p) => p.values.get(game.logicTypes["Horizontal"] ?? -1))).toEqual([123, 123]);
});

test("type errors carry positions", () => {
  expect(() => compile(`device light: WallLight at d0\nfn main() { light.Temperature <- 3 }`)).toThrow(/2:18.*cannot write Temperature/);
  expect(() => compile(`device light: WallLigt at d0\nfn main() { }`)).toThrow(/did you mean WallLight/);
  expect(() => compile(`enum E { A, B }\nfn f(e: E) = match e { A => 1 }\nfn main() { self.Setting <- f(A) }`)).toThrow(/missing B/);
  expect(() => compile(`fn f(n: num): num = if n > 0 { 1 + f(n - 1) } else { 0 }\nfn main() { self.Setting <- f(3) }`)).toThrow(/not in tail position/);
});

test("constants may call functions, branch and match at compile time", () => {
  const source = `enum Size { Small, Large }
const A = 5
fn double(i: num) = i * 2
fn pick(s: Size) = match s { Small => 1, Large => 10 }
fn clampTo(x: num, hi: num) = if x > hi { hi } else { x }
const B = double(A)
const C = pick(Large) + clampTo(B * 3, 20)
fn main() {
  self.Setting <- B + C
}`;
  expect(compile(source).code).toBe("s db Setting 40");
});

test("constants still reject runtime values", () => {
  expect(() => compile(`device s: GasSensor at d0\nconst T = s.Pressure\nfn main() { self.Setting <- T }`)).toThrow(/2:12.*compile-time constant/);
  expect(() => compile(`fn r() = rand()\nconst T = r()\nfn main() { self.Setting <- T }`)).toThrow(/compile-time constant/);
});
