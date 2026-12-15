import { expect, test } from "bun:test";
import { adjacent } from "../src/backend/ladder";
import { compile } from "../src/compiler";
import { game } from "../src/game";
import { Ic10Machine } from "../src/ic10/machine";
import { makeDevice, World, type SimDevice } from "../src/ic10/world";
import { differentialTest } from "../src/interp/harness";
import { IrInterpreter } from "../src/interp/ir-interp";
import { parse } from "../src/lang/parser";
import { lowerProgram } from "../src/lower/lower";

const bands = (low: number, middle: number, high: number, status = "lamp.On <- now != Hold"): string => `enum Flow { Hold, Charge, Drain }
device line: GasSensor at d0
device feed: VolumePump at d1
device relief: ActiveVent at d2
device lamp: WallLight at d3
fn main(flow: Flow = Hold) {
  let p = line.Pressure
  let now = match flow {
    Hold if p < ${low} => Charge,
    Hold if p > ${high} => Drain,
    Charge if p >= ${middle} => Hold,
    Drain if p <= ${middle} => Hold,
    f => f,
  }
  feed.On <- now == Charge
  relief.On <- now == Drain
  ${status}
  yield
  main(now)
}`;

const faithful = (source: string, code: string, rules: "strict" | "game"): void => {
  for (const seed of [1, 7919, 104729, 15485863]) {
    const divergence = differentialTest(source, code, 500, seed, seed > 1, seed === 15485863, rules);
    expect(divergence ? `seed ${seed} tick ${divergence.tick}: expected ${divergence.expected} but got ${divergence.actual}\n${code}` : undefined).toBeUndefined();
  }
};

const rig = (): { world: World; sensor: SimDevice; outputs: SimDevice[] } => {
  const sensor = makeDevice("StructureGasSensor", { Pressure: 0 });
  const outputs = [makeDevice("StructureVolumePump"), makeDevice("StructureActiveVent"), makeDevice("StructureWallLight")];
  return { world: new World([sensor, ...outputs], [], makeDevice("StructureCircuitHousing")), sensor, outputs };
};

const PRESSURE = game.logicTypes.Pressure ?? -1;
const ON = game.logicTypes.On ?? -1;

const edgesAgree = (source: string, code: string, [low, middle, high]: [number, number, number]): void => {
  const [reference, target] = [rig(), rig()];
  const interpreter = new IrInterpreter(lowerProgram(parse(source)).func, reference.world);
  const machine = new Ic10Machine(code, target.world);
  const around = (bound: number): number[] => [adjacent(adjacent(bound, false), false), adjacent(bound, false), bound, adjacent(bound, true), adjacent(adjacent(bound, true), true)];
  const edges = [...[low, middle, high].flatMap(around), high + high - low, low + low - high, 0, Number.MAX_VALUE, -Number.MAX_VALUE, Infinity, -Infinity];
  const switches = ({ outputs }: { outputs: SimDevice[] }): string => outputs.map((device) => device.values.get(ON) ?? 0).join("");
  const feed = (reading: number): void => {
    reference.sensor.values.set(PRESSURE, reading);
    target.sensor.values.set(PRESSURE, reading);
    interpreter.tick();
    machine.tick();
    expect(`${reading}: ${switches(target)}`).toBe(`${reading}: ${switches(reference)}`);
  };
  for (const entry of [[], [low - 1], [high + 1]]) {
    for (const edge of edges) {
      [middle, ...entry, edge, edge].forEach(feed);
    }
  }
  expect(machine.error).toBeUndefined();
};

test("two bands that mirror each other around their shared return threshold keep one state in sp", () => {
  for (const limits of [[80, 100, 120], [286.65, 291.4, 296.15], [-12.5, -2, 8.5]] as const) {
    const [low, middle, high] = limits;
    const source = bands(low, middle, high);
    const { code, lines } = compile(source, { level: 2 });
    expect(code).toMatch(/^move r0 \S+\nl r1 d0 Pressure\nsub r2 \S+ r1\nslt r\d+ r1 rr16\nslt r\d+ r2 rr16\n/);
    expect(code).toMatch(/^select sp r\d+ 2 r\d+$/m);
    expect(code).toMatch(/^s d3 On sp$/m);
    expect(lines).toBe(10);
    faithful(source, code, "game");
    edgesAgree(source, code, [low, middle, high]);
  }
}, 60000);

test("the mirrored form needs a reading that is never NaN", () => {
  const source = bands(80, 100, 120);
  const { code } = compile(source, { level: 1 });
  expect(code).not.toContain("rr16");
  faithful(source, code, "strict");
}, 60000);

test("bands that are not mirror images of each other keep their own thresholds", () => {
  for (const limits of [[80, 100, 130], [15.08, 24.02, 32.96], [80, 85, 100]] as const) {
    const [low, middle, high] = limits;
    const source = bands(low, middle, high);
    const { code } = compile(source, { level: 2 });
    expect(code).not.toMatch(/^sub /m);
    expect(code).not.toMatch(/rr16\n.*rr16/);
    faithful(source, code, "game");
    edgesAgree(source, code, [low, middle, high]);
  }
  const apart = bands(80, 100, 120).replace("p <= 100", "p <= 101");
  const kept = compile(apart, { level: 2 }).code;
  expect(kept).not.toMatch(/^sub /m);
  faithful(apart, kept, "game");
}, 60000);

test("a mirrored state that is shown as a number keeps its source values", () => {
  const source = bands(80, 100, 120, "lamp.On <- now != Hold\n  self.Setting <- num(flow)");
  const { code } = compile(source, { level: 2 });
  expect(code).not.toContain("rr16");
  faithful(source, code, "game");
}, 60000);
