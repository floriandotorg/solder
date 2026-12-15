import { expect, test } from "bun:test";
import { formatNumber } from "../src/backend/emit";
import { Ic10Machine, makeDevice, World } from "../src/ic10/machine";
import { parseGameNumber } from "../src/ic10/number";
import { setReagent } from "../src/ic10/world";
import { game, prefabHash } from "../src/game";

const env = () => {
  const sensor = makeDevice("StructureGasSensor", { Temperature: 280 });
  const light = makeDevice("StructureWallLight");
  return { sensor, light, env: new World([sensor, light], [], makeDevice("StructureCircuitHousing")) };
};

test("loads, compares, stores and loops", () => {
  const { sensor, light, env: e } = env();
  const m = new Ic10Machine("l r0 d0 Temperature\nslt r0 r0 290\ns d1 On r0\nj 0", e);
  m.tick();
  expect(light.values.get(game.logicTypes["On"] ?? -1)).toBe(1);
  sensor.values.set(game.logicTypes["Temperature"] ?? -1, 300);
  m.tick();
  expect(light.values.get(game.logicTypes["On"] ?? -1)).toBe(0);
});

test("negative jump yields and continues at the absolute line", () => {
  const { env: e } = env();
  const m = new Ic10Machine("move r0 0\nadd r0 r0 1\nj -1", e);
  m.tick();
  expect(m.registers[0]).toBe(1);
  m.tick();
  expect(m.registers[0]).toBe(2);
});

test("falling off the end halts", () => {
  const { env: e } = env();
  const m = new Ic10Machine("add r0 r0 1", e);
  m.tick();
  m.tick();
  expect(m.registers[0]).toBe(1);
  expect(m.halted).toBe(true);
});

test("strict mode rejects unreadable logic types", () => {
  const { env: e } = env();
  const m = new Ic10Machine("l r0 d1 Temperature", e);
  m.tick();
  expect(m.error?.kind).toBe("IncorrectLogicType");
});

test("128 instructions per tick", () => {
  const { env: e } = env();
  const m = new Ic10Machine("add r0 r0 1\nj 0", e);
  m.tick();
  expect(m.registers[0]).toBe(64);
});

test("boolean properties clamp through float32 like Mathf.Clamp", () => {
  const { light, env: e } = env();
  const m = new Ic10Machine("s d1 On 0.99999999\ns d1 Lock 0.9999", e);
  m.tick();
  expect(light.values.get(game.logicTypes["On"] ?? -1)).toBe(1);
  expect(light.values.get(game.logicTypes["Lock"] ?? -1)).toBe(0);
});

test("lr reads the reagents of a device by mode and hash", () => {
  const furnace = makeDevice("StructureFurnace");
  setReagent(furnace, "Contents", prefabHash("Iron"), 4);
  setReagent(furnace, "Recipe", prefabHash("Gold"), 2);
  const m = new Ic10Machine('lr r0 d0 Contents HASH("Iron")\nlr r1 d0 2 HASH("Gold")\nlr r2 d0 Required HASH("Iron")', new World([furnace], [], makeDevice("StructureCircuitHousing")));
  m.tick();
  expect(m.error).toBeUndefined();
  expect([m.registers[0], m.registers[1], m.registers[2]]).toEqual([4, 2, 0]);
});

test("number literals are read like the game reads them", () => {
  for (const text of ["1", "0.5", "293.15", "-60", "0.001667022705078125", "2.00042724609375", "29.999999999999996", "16777215", "0.000000476837158203125"]) {
    expect(parseGameNumber(text)).toBe(Number(text));
  }
  expect(parseGameNumber("1e5")).toBeUndefined();
  expect(Object.is(parseGameNumber("-0"), 0)).toBe(true);
  expect(parseGameNumber("0.12345678901234567891")).toBe(parseGameNumber("0.123456789012345678"));
  let seed = 12345;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  let inexact = 0;
  for (let n = 0; n < 20000; ++n) {
    const value = (next() - 0.3) * 10 ** Math.floor(next() * 12 - 4);
    inexact += Number(!Object.is(parseGameNumber(String(value)) ?? value, value) && !String(value).includes("e"));
    expect(parseGameNumber(formatNumber(value))).toBe(value);
  }
  expect(inexact).toBeGreaterThan(0);
});

test("an indirect register index rounds half to even like the game", () => {
  const world = new World([], [], makeDevice("StructureCircuitHousing"));
  const machine = new Ic10Machine("move r0 0.5\nmove r1 7\nmove r2 rr0\nmove r0 1.5\nmove r3 9\nmove r4 rr0", world);
  machine.tick();
  expect(machine.registers[2]).toBe(0.5);
  expect(machine.registers[4]).toBe(0.5);
});

test("max and min return the second operand for equal values like the game", () => {
  const run = (line: string): number => {
    const machine = new Ic10Machine(`mul r1 0 -1\n${line}\ndiv r0 1 r0`, new World([], [], makeDevice("StructureCircuitHousing")));
    machine.tick();
    return machine.registers[0] ?? NaN;
  };
  expect(run("max r0 0 r1")).toBe(-Infinity);
  expect(run("max r0 r1 0")).toBe(Infinity);
  expect(run("min r0 r1 0")).toBe(Infinity);
  expect(run("min r0 0 r1")).toBe(-Infinity);
  expect(run("clamp r0 r1 0 1")).toBe(Infinity);
});
