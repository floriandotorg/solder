import { game, readFact } from "../game";
import { Ic10Machine } from "../ic10/machine";
import { makeDevice, setReagent, World, type SimDevice } from "../ic10/world";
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

const SPECIAL_VALUES = [NaN, NaN, Infinity, -Infinity];

const randomValue = (rng: Rng, constants: number[], special = false): number => {
  if (special && rng() < 0.1) {
    return pick(rng, SPECIAL_VALUES) ?? NaN;
  }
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

const buildWorlds = (devices: DeviceVal[]): Setup => {
  const make = (): { world: World; devices: SimDevice[] } => {
    const pins: (SimDevice | undefined)[] = [];
    const network: SimDevice[] = [];
    const housing = makeDevice("StructureCircuitHousing");
    const all: SimDevice[] = [housing];
    const reserved = new Set(devices.flatMap(({ binding }) =>
      binding.k === "ref" && binding.id.k === "c" ? [Math.trunc(binding.id.v)] : []));
    const referenced = new Set<SimDevice>();
    let nextId = 1000;
    for (const d of devices) {
      if (d.binding.k === "pin") {
        const device = makeDevice(d.info.prefab);
        pins[d.binding.pin] = device;
        all.push(device);
      } else if (d.binding.k === "ref" && d.binding.id.k === "c") {
        const device = makeDevice(d.info.prefab);
        device.referenceId = Math.trunc(d.binding.id.v);
        referenced.add(device);
        network.push(device);
        all.push(device);
      } else if (d.binding.k === "batch") {
        for (let n = 0; n < 3; ++n) {
          const device = makeDevice(d.info.prefab, {}, { name: n < 2 && d.binding.nameText ? d.binding.nameText : `${d.info.prefab}-${n}` });
          network.push(device);
          all.push(device);
        }
      }
    }
    for (const device of all) {
      if (referenced.has(device)) {
        continue;
      }
      while (reserved.has(++nextId)) {
        continue;
      }
      device.referenceId = nextId;
    }
    return { world: new World(pins, network, housing), devices: all };
  };
  const a = make();
  const b = make();
  return { worlds: [a.world, b.world], inputs: { pairs: a.devices.map((d, n): [SimDevice, SimDevice] => [d, b.devices[n] ?? d]) } };
};

const reagentReads = (func: Func): [number, number][] =>
  [...func.blocks.values()].flatMap((block) =>
    block.insts.flatMap((i): [number, number][] => (i.k === "loadReagent" && i.mode.k === "c" && i.hash.k === "c" ? [[i.mode.v, i.hash.v]] : [])),
  );

export type Rules = "strict" | "game";

type Fact = (prefab: string, name: string) => ReturnType<typeof readFact>;

const noFact: Fact = () => undefined;

const randomizeInputs = (pairs: [SimDevice, SimDevice][], rng: Rng, constants: number[], reagents: [number, number][], special = false, fact: Fact = noFact): void => {
  for (const [a, b] of pairs) {
    const info = a.info;
    if (!info) {
      continue;
    }
    if (info.read.includes("Reagents")) {
      for (const [mode, hash] of reagents) {
        if (rng() < 0.5) {
          const v = randomValue(rng, constants, special);
          setReagent(a, mode, hash, v);
          setReagent(b, mode, hash, v);
        }
      }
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
      const known = fact(a.prefab, name);
      const raw = randomValue(rng, constants, special && !known);
      const v = known === "flag" ? Math.round(rng())
        : known === "unit" ? (raw >= 0 && raw <= 1 ? raw : rng() < 0.3 ? Math.round(rng()) : rng()) : known === "positive" ? Math.abs(raw) : raw;
      a.values.set(id, v);
      b.values.set(id, v);
    }
  }
};

const sortingClasses = Object.values(game.enums.SortingClass ?? {});

const randomizeControls = (pairs: Setup["inputs"]["pairs"], rng: Rng, constants: number[], hashes: number[], special = false, fact: Fact = noFact): void => {
  for (const [a, b] of pairs) {
    for (const name of ["Open", "Setting"]) {
      const id = game.logicTypes[name];
      if (id !== undefined && ["StructureLogicSwitch", "StructureLogicDial"].includes(a.prefab) && a.info?.read.includes(name)) {
        const value = name === "Open" ? Math.round(rng()) : fact(a.prefab, name) === "whole" ? Math.max(0, Math.round(randomValue(rng, constants))) : randomValue(rng, constants, special);
        a.values.set(id, value);
        b.values.set(id, value);
      }
    }
    const occupied = game.logicSlotTypes.Occupied;
    if (occupied !== undefined && a.slots[0] && b.slots[0]) {
      const value = Math.round(rng());
      a.slots[0].set(occupied, value);
      b.slots[0].set(occupied, value);
    }
    const sorting = game.logicSlotTypes.SortingClass;
    if (sorting !== undefined && a.slots[0] && b.slots[0] && sortingClasses.length) {
      const value = pick(rng, sortingClasses) ?? 0;
      a.slots[0].set(sorting, value);
      b.slots[0].set(sorting, value);
    }
    const id = game.logicSlotTypes.OccupantHash;
    if (id !== undefined && hashes.length && a.slots[0] && b.slots[0]) {
      const value = pick(rng, [0, ...hashes]) ?? 0;
      a.slots[0].set(id, value);
      b.slots[0].set(id, value);
    }
  }
};

const changedOutputs = (world: World, rules: Rules): string => {
  const ordered = rules === "game" ? [...world.writes].sort((a, b) => a.device.referenceId - b.device.referenceId) : world.writes;
  const changes = ordered.map(({ device, logicType, value }) => `${device.referenceId}.${logicType}=${value}`);
  world.writes.length = 0;
  return changes.join(", ");
};

const slotState = (world: World): string =>
  [world.housing, ...world.pins, ...world.network]
    .flatMap((device) => device?.slots.map((slot) => [...slot].map(([k, v]) => `${k}=${v}`).sort().join(",")) ?? [])
    .join("|");

export type Divergence = { tick: number; expected: string; actual: string };

export const differentialTest = (source: string, code: string, ticks: number, seed: number, arena: boolean | "cold" = false, special = false, rules: Rules = "strict"): Divergence | undefined => {
  const fact: Fact = rules === "game" ? readFact : noFact;
  const lowered = lowerProgram(parse(source));
  simplifyCfg(lowered.func);
  const rng = seededRng(seed);
  const constants = programConstants(lowered.func);
  const reagents = reagentReads(lowered.func);
  const setup = buildWorlds(lowered.devices);
  const [reference, target] = setup.worlds;
  reference.deviceLimits = target.deviceLimits = rules === "game";
  const blocks = [...lowered.func.blocks.values()];
  const setting = game.logicTypes.Setting;
  const housingInput = setting !== undefined && blocks.some((block) => block.insts.some((i) =>
    i.k === "load" && i.dev.k === "self" && i.prop.k === "c" && i.prop.v === setting))
    && !blocks.some((block) => block.insts.some((i) => i.k === "store" && i.dev.k === "self" && i.prop.k === "c" && i.prop.v === setting));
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
    randomizeInputs(setup.inputs.pairs, rng, constants, reagents, special, fact);
    if (arena) {
      randomizeControls(setup.inputs.pairs, rng, constants, hashes, special, fact);
      if (housingInput && setting !== undefined) {
        const value = randomValue(rng, constants, special);
        reference.housing.values.set(setting, value);
        target.housing.values.set(setting, value);
      }
    }
    reference.tick = tick;
    interpreter.tick();
    const alreadyHalted = machine.halted;
    machine.tick();
    for (let n = 0; n < reference.stack.length; ++n) {
      if (!Object.is(reference.stack[n], target.stack[n])) {
        return { tick, expected: `stack[${n}]=${reference.stack[n]}`, actual: `stack[${n}]=${target.stack[n]}` };
      }
    }
    if (arena && !special && (interpreter.error || machine.error)) {
      return { tick, expected: "successful execution", actual: interpreter.error ?? machine.error?.kind ?? "" };
    }
    const remaining = Number.isNaN(machine.sleepRemaining) ? undefined : machine.sleepRemaining;
    if (arena && interpreter.sleepRemaining !== remaining) {
      const state = (seconds: number | undefined) => seconds === undefined ? "awake" : `sleep ${seconds}`;
      return { tick, expected: state(interpreter.sleepRemaining), actual: state(remaining) };
    }
    if (arena && machine.exhaustedBudget && rules === "strict") {
      return { tick, expected: "explicit pause or halt", actual: "instruction budget exhausted" };
    }
    if (arena && interpreter.halted && !machine.halted) {
      return { tick, expected: "halted", actual: "running" };
    }
    if (arena && !interpreter.halted && machine.halted && (continuous || alreadyHalted)) {
      return { tick, expected: "running", actual: "halted" };
    }
    if (arena) {
      const changes = changedOutputs(reference, rules);
      const emitted = changedOutputs(target, rules);
      if (changes !== emitted && !(rules === "game" && machine.exhaustedBudget)) {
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
  const reagents = reagentReads(lowered.func);
  const setup = buildWorlds(lowered.devices);
  const [reference, target] = setup.worlds;
  const a = new IrInterpreter(lowered.func, reference);
  const b = new IrInterpreter(candidate, target);
  for (let tick = 1; tick <= ticks; ++tick) {
    randomizeInputs(setup.inputs.pairs, rng, constants, reagents);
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
