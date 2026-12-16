import { expect, test } from "bun:test";
import { compile } from "../src/compiler";
import { Ic10Machine } from "../src/ic10/machine";
import { makeDevice, World } from "../src/ic10/world";
import { differentialTest } from "../src/interp/harness";

const NARROW_SEARCH = { encodings: false, search: { width: 2, patience: 2 } };

const faithful = (source: string): string => {
  const { code } = compile(source, { effort: 30 });
  for (const candidate of [code, compile(source, NARROW_SEARCH).code]) {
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

const AIR = (state: string, extra: string, color: string): string => `
enum Air { Good, Thin, Toxic }
device room: GasSensor at d0
device battery: Battery at d1
device generator: SolidFuelGenerator at d2
device vent: ActiveVent at d3
device door: Airlock at d4
device panel: ConsoleLED5 at d5
fn main(${state}) {
  let air = if room.RatioCarbonDioxide > 0.02 { Toxic } else if room.Pressure < 90 { Thin } else { Good }
  ${extra}
  vent.On <- air == Thin
  door.Lock <- air != Good
  panel.Color <- match air { Toxic => Color.Red, Thin => Color.Orange, Good => ${color} }
  yield
  main(${state ? "on" : ""})
}`;

test("a test of a two-flag choice written to a switch reads the second flag through the first", () => {
  const hysteresis = `let charge = battery.Ratio
  let on = if running { charge <= 0.9 } else { charge < 0.4 }
  generator.On <- on`;
  const code = faithful(AIR("running: bool = false", hysteresis, "if on { Color.Yellow } else { Color.Green }"));
  expect(code).toMatch(/^s d3 On rr\d+$/m);
  expect(code).not.toMatch(/^seq /m);
  expect(code.split("\n").length).toBeLessThanOrEqual(17);
}, 30000);

test("a test of a two-flag choice keeps its comparison when no register stores the off state", () => {
  const code = faithful(AIR("", "", "Color.Green"));
  expect(code).toMatch(/^seq /m);
  expect(code).not.toContain(" rr");
});

const ROOMS = (low: number, high: number, gate: "or" | "and"): string => `
device sensorA: GasSensor at d0
device sensorB: GasSensor at d1
device heaterA: WallHeater at d2
device heaterB: WallHeater at d3
device beacon: FlashingLight at d4
fn main(a: bool = false, b: bool = false) {
  let ta = sensorA.Temperature
  let tb = sensorB.Temperature
  let na = if a { ta <= ${high} } else { ta < ${low} }
  let nb = if b { tb <= ${high} } else { tb < ${low} }
  heaterA.On <- na
  heaterB.On <- nb
  beacon.On <- na ${gate} nb
  yield
  main(na, nb)
}`;

test("a state that gates a switch moves to sp when a threshold register can stand in for it", () => {
  for (const source of [ROOMS(288, 294, "or"), ROOMS(0.4, 0.9, "and")]) {
    const code = faithful(source);
    const lines = code.split("\n");
    expect(lines.filter((line) => /^move \S+ 0$/.test(line)).length).toBe(1);
    expect(lines).toContain("s d4 On rr16");
    expect(lines.at(-1)).toBe("j -1");
    expect(lines.length).toBe(11);
  }
});

test("a state that gates a switch stays in its table register when no threshold stores the same bit", () => {
  for (const source of [ROOMS(0.4, 0.9, "or"), ROOMS(288, 294, "and")]) {
    const code = faithful(source);
    expect(code).not.toContain("rr16");
    expect(code).toMatch(/^s d4 On rr[01]$/m);
    expect(code.split("\n").length).toBe(12);
  }
});
