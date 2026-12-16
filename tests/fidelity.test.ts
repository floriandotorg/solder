import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { compile } from "../src/compiler";
import { Ic10Machine } from "../src/ic10/machine";
import { makeDevice, World } from "../src/ic10/world";
import { differentialTest } from "../src/interp/harness";
import { game } from "../src/game";

const NARROW_SEARCH = { encodings: false, search: { width: 2, patience: 2 } };

const variants = (source: string, effort = 30): [string, string][] => [
  ["default", compile(source, { effort }).code],
  ["narrow search", compile(source, NARROW_SEARCH).code],
  ["unoptimized", compile(source, { optimize: false }).code],
];

const expectFaithful = (source: string, special: boolean, ticks = 300, seeds = 5): void => {
  for (const [name, code] of variants(source)) {
    for (let seed = 1; seed <= seeds; ++seed) {
      const divergence = differentialTest(source, code, ticks, seed * 48611, seed % 2 === 0, special);
      expect(divergence ? `${name} seed ${seed} tick ${divergence.tick}: expected ${divergence.expected} but got ${divergence.actual}\n${code}` : undefined).toBeUndefined();
    }
  }
};

test("two consecutive pauses stay two ticks when a branch targets the first one", () => {
  expectFaithful(`
device sensor: GasSensor at d0
device display: ConsoleLED5 at d1
fn main() {
  yield
  display.Setting <- 5
  if sensor.Temperature > 262 { display.Setting <- 7 }
  yield
  main()
}`, false);
});

test("a branch to the first of three pauses keeps all three", () => {
  expectFaithful(`
device sensor: GasSensor at d0
device display: ConsoleLED5 at d1
fn main() {
  yield
  display.Setting <- sensor.Pressure
  if sensor.Temperature > 262 { display.Setting <- 7 }
  yield
  yield
  main()
}`, false);
});

const setting = game.logicTypes.Setting ?? 0;
const pressure = game.logicTypes.Pressure ?? 0;

const ratioSource = `
device tank: GasSensor at d0
device pipe: GasSensor at d1
device display: ConsoleLED5 at d2
fn main() {
  let ratio = tank.Pressure / pipe.Pressure
  display.Setting <- 0
  if ratio > 0.5 { display.Setting <- 1 }
  yield
  main()
}`;

test("a NaN ratio from zero divided by zero does not enter a guarded branch", () => {
  for (const [name, code] of variants(ratioSource)) {
    const tank = makeDevice("StructureGasSensor", { Pressure: 0 });
    const pipe = makeDevice("StructureGasSensor", { Pressure: 0 });
    const display = makeDevice("StructureConsoleLED5");
    const machine = new Ic10Machine(code, new World([tank, pipe, display], [], makeDevice("StructureCircuitHousing")));
    machine.tick();
    expect(`${name}: ${display.values.get(setting)}`).toBe(`${name}: 0`);
    tank.values.set(pressure, 3);
    pipe.values.set(pressure, 2);
    machine.tick();
    expect(`${name}: ${display.values.get(setting)}`).toBe(`${name}: 1`);
  }
});

const nanPrograms: [string, string][] = [
  ["a guarded write", ratioSource],
  ["an if with both arms writing", `
device sensor: GasSensor at d0
device pump: VolumePump at d1
device display: ConsoleLED5 at d2
fn main() {
  let p = sensor.Pressure
  if p >= 100 {
    pump.On <- true
    display.Setting <- p
  } else {
    pump.On <- false
  }
  yield
  main()
}`],
  ["a negated comparison", `
device sensor: GasSensor at d0
device light: WallLight at d1
device display: ConsoleLED5 at d2
fn main() {
  let t = sensor.Temperature
  light.On <- not (t < 290)
  display.Setting <- if not (t <= 300) { 1 } else { t }
  yield
  main()
}`],
  ["hysteresis with a threshold selected by state", `
device sensor: GasSensor at d0
device pump: VolumePump at d1
device display: ConsoleLED5 at d2
fn main(on: bool = false) {
  let p = sensor.Pressure
  let next = p < 40 or (on and p <= 90)
  pump.On <- next
  if next { display.Setting <- p } else { display.Setting <- 0 }
  yield
  main(next)
}`],
  ["a chained state decision", `
enum Power { Solar, Battery, Generator }
device cell: GasSensor at d0
device panel: GasSensor at d1
device pump: VolumePump at d2
device display: ConsoleLED5 at d3
fn source(charge: num, solar: num, previous: Power): Power =
  if charge < 0.25 { Generator }
  else if previous == Generator and charge < 0.95 { Generator }
  else if solar > 50 { Solar }
  else { Battery }
fn main(power: Power = Battery) {
  let next = source(cell.Pressure, panel.Temperature, power)
  pump.On <- next == Generator
  display.Setting <- match next { Solar => 1, Battery => 2, Generator => 3 }
  yield
  main(next)
}`],
  ["waiting on a threshold", `
device sensor: GasSensor at d0
device light: WallLight at d1
fn main() {
  wait sensor.Pressure > 50
  light.On <- true
  wait sensor.Pressure <= 50
  light.On <- false
  main()
}`],
  ["a counted loop with a conditional write", `
device sensor: GasSensor at d0
device display: ConsoleLED5 at d1
fn main() {
  range(8).forEach(fn(n) => {
    if sensor.Pressure > n * 10 { display.Setting <- n }
    yield
  })
  main()
}`],
  ["a filtered average", `
device a: GasSensor at d0
device b: GasSensor at d1
device c: GasSensor at d2
device display: ConsoleLED5 at d3
fn main() {
  let valid = [a, b, c].map(fn(s) => s.Pressure).filter(fn(p) => p > 1 and p < 1000)
  display.Setting <- if valid.length > 0 { valid.average() } else { 0 }
  yield
  main()
}`],
];

for (const [name, source] of nanPrograms) {
  test(`NaN and infinite readings follow the source semantics for ${name}`, () => {
    expectFaithful(source, true, 400, 8);
  }, 60000);
}

const files = ["examples", "bench/programs", "bench/arena", "bench/controllers", "bench/workloads", "bench/sequences", "bench/curves"].flatMap((dir) =>
  readdirSync(dir).filter((f) => f.endsWith(".solder")).sort().map((f) => `${dir}/${f}`));

for (const file of files) {
  test(`compiled ${file} matches the reference with NaN and infinite readings`, () => {
    const source = readFileSync(file, "utf8");
    for (const [name, code] of variants(source, 120)) {
      for (let seed = 1; seed <= 6; ++seed) {
        const divergence = differentialTest(source, code, 500, seed * 7919, seed % 2 === 0, true);
        expect(divergence ? `${name} seed ${seed} tick ${divergence.tick}: expected ${divergence.expected} but got ${divergence.actual}` : undefined).toBeUndefined();
      }
    }
  }, 120000);
}

test("a negative zero constant keeps its sign in the emitted code", () => {
  expectFaithful(`
device sensor: GasSensor at d0
fn main() {
  self.mem(0) <- sensor.Pressure * (0 * -2)
  self.mem(1) <- 1 / (abs(sensor.Temperature) * (0 * -2))
  yield
  main()
}`, false);
});
