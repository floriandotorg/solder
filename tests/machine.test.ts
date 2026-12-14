import { expect, test } from "bun:test";
import { Ic10Machine, makeDevice, World } from "../src/ic10/machine";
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
