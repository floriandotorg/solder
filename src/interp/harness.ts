import { game } from "../game";
import { Ic10Machine } from "../ic10/machine";
import { makeDevice, World, type SimDevice } from "../ic10/world";
import { instUses, termUses, type Func } from "../ir/ir";
import { parse } from "../lang/parser";
import { lowerProgram } from "../lower/lower";
import type { DeviceVal } from "../lower/values";
import { simplifyCfg } from "../opt/simplify";
import { IrInterpreter } from "./ir-interp";

export type Rng = () => number;

export const seededRng = (seed: number): Rng => {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 4294967296;
  };
};

const programConstants = (func: Func): number[] => {
  const values = new Set<number>();
  for (const block of func.blocks.values()) {
    for (const o of [...block.insts.flatMap(instUses), ...termUses(block.term)]) {
      if (o.k === "c" && Number.isFinite(o.v) && Math.abs(o.v) < 1e7) {
        values.add(o.v);
      }
    }
  }
  return [...values];
};

const pick = <T>(rng: Rng, items: T[]): T | undefined => items[Math.floor(rng() * items.length)];

const randomValue = (rng: Rng, constants: number[]): number => {
  const r = rng();
  if (r < 0.45 && constants.length > 0) {
    const c = pick(rng, constants) ?? 0;
    return c + (pick(rng, [-1, -0.5, -0.001, 0, 0, 0.001, 0.5, 1]) ?? 0);
  }
  if (r < 0.65) {
    return Math.floor(rng() * 4);
  }
  if (r < 0.85) {
    return 250 + rng() * 100;
  }
  return rng() * 2 - 0.5;
};

type Setup = { worlds: [World, World]; inputs: { pairs: [SimDevice, SimDevice][] } };

const buildWorlds = (devices: DeviceVal[], rng: Rng): Setup => {
  const make = (): { world: World; devices: SimDevice[] } => {
    const pins: (SimDevice | undefined)[] = [];
    const network: SimDevice[] = [];
    const housing = makeDevice("StructureCircuitHousing");
    const all: SimDevice[] = [housing];
    for (const d of devices) {
      if (d.binding.k === "pin") {
        const device = makeDevice(d.info.prefab);
        pins[d.binding.pin] = device;
        all.push(device);
      } else if (d.binding.k === "batch") {
        for (let n = 0; n < 3; ++n) {
          const device = makeDevice(d.info.prefab, {}, { name: n < 2 && d.binding.nameText ? d.binding.nameText : `${d.info.prefab}-${n}` });
          network.push(device);
          all.push(device);
        }
      }
    }
    return { world: new World(pins, network, housing), devices: all };
  };
  const a = make();
  const b = make();
  b.devices.forEach((d, n) => {
    const twin = a.devices[n];
    if (twin) {
      d.referenceId = twin.referenceId;
    }
  });
  void rng;
  return { worlds: [a.world, b.world], inputs: { pairs: a.devices.map((d, n): [SimDevice, SimDevice] => [d, b.devices[n] ?? d]) } };
};

const randomizeInputs = (pairs: [SimDevice, SimDevice][], rng: Rng, constants: number[]): void => {
  for (const [a, b] of pairs) {
    const info = a.info;
    if (!info) {
      continue;
    }
    for (const name of info.read) {
      if (info.write.includes(name) || name === "PrefabHash" || name === "ReferenceId" || name === "NameHash") {
        continue;
      }
      if (rng() < 0.5) {
        continue;
      }
      const id = game.logicTypes[name];
      if (id === undefined) {
        continue;
      }
      const v = randomValue(rng, constants);
      a.values.set(id, v);
      b.values.set(id, v);
    }
  }
};

const randomizeControls = (pairs: Setup["inputs"]["pairs"], rng: Rng, constants: number[], hashes: number[]): void => {
  for (const [a, b] of pairs) {
    for (const name of ["Open", "Setting"]) {
      const id = game.logicTypes[name];
      if (id !== undefined && ["StructureLogicSwitch", "StructureLogicDial"].includes(a.prefab) && a.info?.read.includes(name)) {
        const value = name === "Open" ? Math.round(rng()) : randomValue(rng, constants);
        a.values.set(id, value);
        b.values.set(id, value);
      }
    }
    const id = game.logicSlotTypes.OccupantHash;
    if (id !== undefined && hashes.length && a.slots[0] && b.slots[0]) {
      const value = pick(rng, [0, ...hashes]) ?? 0;
      a.slots[0].set(id, value);
      b.slots[0].set(id, value);
    }
  }
};

const changedOutputs = (world: World): string => {
  const changes = world.writes.map(({ device, logicType, value }) => `${device.referenceId}.${logicType}=${value}`);
  world.writes.length = 0;
  return changes.join(", ");
};

const slotState = (world: World): string =>
  [world.housing, ...world.pins, ...world.network]
    .flatMap((device) => device?.slots.map((slot) => [...slot].map(([k, v]) => `${k}=${v}`).sort().join(",")) ?? [])
    .join("|");

export type Divergence = { tick: number; expected: string; actual: string };

export const differentialTest = (source: string, code: string, ticks: number, seed: number, arena: boolean | "cold" = false): Divergence | undefined => {
  const lowered = lowerProgram(parse(source));
  simplifyCfg(lowered.func);
  const rng = seededRng(seed);
  const constants = programConstants(lowered.func);
  const setup = buildWorlds(lowered.devices, rng);
  const [reference, target] = setup.worlds;
  const blocks = [...lowered.func.blocks.values()];
  const continuous = !blocks.some((b) => b.term.k === "halt");
  const hashes = blocks.flatMap((block) =>
    [...block.insts.flatMap(instUses), ...termUses(block.term)].flatMap((o) => o.k === "c" && Math.abs(o.v) >= 1e7 ? [o.v] : []),
  );
  if (arena === true) {
    for (let n = 0; n < reference.stack.length; ++n) {
      reference.stack[n] = target.stack[n] = rng();
    }
  }
  const interpreter = new IrInterpreter(lowered.func, reference);
  const machine = new Ic10Machine(code, target);
  if (arena === true) {
    for (let n = 0; n < machine.registers.length; ++n) {
      if (n !== 16) {
        machine.registers[n] = randomValue(rng, constants);
      }
    }
  }
  for (let tick = 1; tick <= ticks; ++tick) {
    randomizeInputs(setup.inputs.pairs, rng, constants);
    if (arena) {
      randomizeControls(setup.inputs.pairs, rng, constants, hashes);
    }
    reference.tick = tick;
    interpreter.tick();
    machine.tick();
    for (let n = 0; n < reference.stack.length; ++n) {
      if (!Object.is(reference.stack[n], target.stack[n])) {
        return { tick, expected: `stack[${n}]=${reference.stack[n]}`, actual: `stack[${n}]=${target.stack[n]}` };
      }
    }
    if (arena && (interpreter.error || machine.error)) {
      return { tick, expected: "successful execution", actual: interpreter.error ?? machine.error?.kind ?? "" };
    }
    const sleeping = !Number.isNaN(machine.sleepRemaining);
    if (arena && interpreter.sleeping !== sleeping) {
      return { tick, expected: interpreter.sleeping ? "sleep" : "awake", actual: sleeping ? "sleep" : "awake" };
    }
    if (arena && machine.exhaustedBudget) {
      return { tick, expected: "explicit pause or halt", actual: "instruction budget exhausted" };
    }
    if (arena && interpreter.halted && !machine.halted) {
      return { tick, expected: "halted", actual: "running" };
    }
    if (arena && continuous && machine.halted) {
      return { tick, expected: "running", actual: "halted" };
    }
    if (arena) {
      const changes = changedOutputs(reference);
      const emitted = changedOutputs(target);
      if (changes !== emitted) {
        return { tick, expected: changes, actual: emitted };
      }
      const expected = slotState(reference);
      const actual = slotState(target);
      if (expected !== actual) {
        return { tick, expected, actual };
      }
    }
    const expected = reference.snapshot() + (interpreter.error ? ` error:${interpreter.error}` : "");
    const actual = target.snapshot() + (machine.error ? ` error:${machine.error.kind}` : "");
    if (expected !== actual) {
      return { tick, expected, actual };
    }
  }
  return undefined;
};

export const differentialIr = (source: string, candidate: Func, ticks: number, seed: number): Divergence | undefined => {
  const lowered = lowerProgram(parse(source));
  simplifyCfg(lowered.func);
  const rng = seededRng(seed);
  const constants = programConstants(lowered.func);
  const setup = buildWorlds(lowered.devices, rng);
  const [reference, target] = setup.worlds;
  const a = new IrInterpreter(lowered.func, reference);
  const b = new IrInterpreter(candidate, target);
  for (let tick = 1; tick <= ticks; ++tick) {
    randomizeInputs(setup.inputs.pairs, rng, constants);
    reference.tick = tick;
    target.tick = tick;
    a.tick();
    b.tick();
    const expected = reference.snapshot() + (a.error ? ` error:${a.error}` : "");
    const actual = target.snapshot() + (b.error ? ` error:${b.error}` : "");
    if (expected !== actual) {
      return { tick, expected, actual };
    }
  }
  return undefined;
};
