import { expect, test } from "bun:test";
import { compile } from "../src/compiler";
import { Ic10Machine } from "../src/ic10/machine";
import { makeDevice, World } from "../src/ic10/world";
import { differentialTest } from "../src/interp/harness";

const DRAFT = { encodings: false, search: { width: 2, patience: 2 } };

const faithful = (source: string): string => {
  const { code } = compile(source, { effort: 30 });
  for (const candidate of [code, compile(source, DRAFT).code]) {
    for (let seed = 1; seed <= 8; ++seed) {
      const divergence = differentialTest(source, candidate, 300, seed * 104729, seed % 2 === 0, seed % 3 === 0);
      expect(divergence ? `seed ${seed} tick ${divergence.tick}: expected ${divergence.expected} but got ${divergence.actual}\n${candidate}` : undefined).toBeUndefined();
    }
  }
  return code;
};

const GOAL = `
import std.power
import std.color
import std.math

const LOW = 0.4   // charge where the generator kicks in
const HIGH = 0.9  // charge where it turns off again

device battery: Battery at d0
device generator: SolidFuelGenerator at d1
device led: ConsoleLED5 at d2
device lamp: WallLight at d3

fn main(running: bool = false) {
  let charge = power.chargeRatio(battery)
  let on = power.backupGenerator(running, charge, LOW, HIGH)
  generator.On <- on
  led.On <- true
  led.Setting <- math.percent(charge)
  led.Color <- color.level(charge)
  lamp.On <- not on
  yield
  main(on)
}`;

test("the emulator reads registers indirectly, including through sp", () => {
  const world = new World([], [], makeDevice("StructureCircuitHousing"));
  const machine = new Ic10Machine("move r0 7\nmove r1 9\nmove r5 1\nadd r2 rr5 0\nadd r3 rr16 0\nmove sp 1\nadd r4 rr16 0", world);
  machine.tick();
  expect(machine.error).toBeUndefined();
  expect([machine.registers[2], machine.registers[3], machine.registers[4]]).toEqual([9, 7, 9]);
});

test("a choice between two readings is read through the condition", () => {
  const code = faithful(`
device sensor: GasSensor at d0
device day: LogicMemory at d1
device night: LogicMemory at d2
device display: ConsoleLED5 at d3
device light: WallLight at d4
fn main() {
  let hot = sensor.Temperature > 290
  display.Setting <- if hot { day.Setting } else { night.Setting }
  light.On <- hot
  yield
  main()
}`);
  expect(code).toContain("s d3 Setting rr");
  expect(code.split("\n").length).toBeLessThanOrEqual(8);
});

test("a value that is gated to zero is read through its own flag", () => {
  const code = faithful(`
device sensor: GasSensor at d0
device dial: LogicMemory at d1
device pump: VolumePump at d2
device light: WallLight at d3
fn main() {
  let low = sensor.Pressure < 100
  pump.Setting <- if low { dial.Setting } else { 0 }
  light.On <- low
  yield
  main()
}`);
  expect(code).toContain("s d2 Setting rr0");
  expect(code.split("\n").length).toBeLessThanOrEqual(7);
});

test("a negated flag written to a switch reads registers that already hold fitting values", () => {
  const code = faithful(`
device battery: Battery at d0
device generator: SolidFuelGenerator at d1
device led: ConsoleLED5 at d2
device lamp: WallLight at d3
fn main(running: bool = false) {
  let charge = battery.Ratio
  let on = if running { charge <= 0.9 } else { charge < 0.4 }
  generator.On <- on
  led.Color <- if on { Color.Red } else { Color.Green }
  lamp.On <- not on
  yield
  main(on)
}`);
  expect(code).not.toContain("seqz");
  expect(code.split("\n").length).toBeLessThanOrEqual(9);
});

test("a negated flag keeps its own instruction when no register holds a fitting value", () => {
  const code = faithful(`
device sensor: GasSensor at d0
device cooler: WallCooler at d1
device heater: WallHeater at d2
fn main(cooling: bool = false) {
  let t = sensor.Temperature
  let on = if cooling { t > 295 } else { t > 300 }
  cooler.On <- on
  heater.On <- not on
  yield
  main(on)
}`);
  expect(code).toContain("seqz");
});

test("generator, display and lamp fit in fourteen lines", () => {
  const code = faithful(GOAL);
  expect(code).not.toContain("seqz");
  expect(code.split("\n").length).toBeLessThanOrEqual(14);
  for (let seed = 1; seed <= 12; ++seed) {
    expect(differentialTest(GOAL, code, 600, seed * 7919, seed % 2 === 0 ? "cold" : true, seed % 3 !== 0)).toBeUndefined();
  }
});
