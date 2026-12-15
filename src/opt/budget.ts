import { game, prefabHash } from "../game";
import { pureOps } from "../ic10/semantics";
import type { Func, Operand } from "../ir/ir";
import type { DeviceVal } from "../lower/values";
import { tickLengths } from "../backend/replay";

const LEVEL_WRITES = new Set(["On", "Open", "Lock", "Setting", "Mode", "Color", "Horizontal", "Vertical", "Output"].map((name) => game.logicTypes[name]));

const TICK_BUDGET = 128;

export const repeatsFreely = (func: Func, devices: DeviceVal[]): boolean => {
  let block = func.blocks.get(func.entry);
  let visited = 1;
  while (block && block.insts.length === 0 && block.params.length === 0 && block.term.k === "jump" && block.term.edge.args.length === 0 && visited < func.blocks.size) {
    block = func.blocks.get(block.term.edge.block);
    ++visited;
  }
  if (!block || func.blocks.size !== visited || block.params.length > 0 || block.term.k !== "jump" || block.term.edge.block !== block.id || block.term.edge.args.length > 0) {
    return false;
  }
  if (block.insts.at(-1)?.k !== "yield" || block.insts.filter((inst) => inst.k === "yield").length !== 1) {
    return false;
  }
  const pinHash = new Map(devices.flatMap((device) => (device.binding.k === "pin" ? [[device.binding.pin, prefabHash(device.info.prefab)] as const] : [])));
  const read = { pins: new Set<number>(), hashes: new Set<number>(), memory: false, slots: false };
  const written = { pins: new Set<number>(), hashes: new Set<number>(), memory: false };
  const known = (o: Operand): number | undefined => (o.k === "c" ? o.v : undefined);
  for (const inst of block.insts) {
    if (inst.k === "yield") {
      continue;
    }
    if (inst.k === "op" && pureOps[inst.op]) {
      continue;
    }
    if (inst.k === "load" && inst.dev.k === "pin" && inst.prop.k === "c") {
      read.pins.add(inst.dev.pin);
    } else if (inst.k === "loadBatch" && !inst.batch.name && known(inst.batch.hash) !== undefined && inst.prop.k === "c" && inst.mode.k === "c") {
      read.hashes.add(known(inst.batch.hash) ?? 0);
    } else if (inst.k === "loadSlot" && inst.dev.k === "pin" && inst.slot.k === "c" && inst.prop.k === "c") {
      read.slots = true;
    } else if (inst.k === "get" && inst.dev.k === "self" && inst.addr.k === "c") {
      read.memory = true;
    } else if (inst.k === "put" && inst.dev.k === "self" && inst.addr.k === "c") {
      written.memory = true;
    } else if (inst.k === "store" && inst.dev.k === "pin" && LEVEL_WRITES.has(known(inst.prop))) {
      written.pins.add(inst.dev.pin);
    } else if (inst.k === "storeBatch" && !inst.batch.name && known(inst.batch.hash) !== undefined && LEVEL_WRITES.has(known(inst.prop))) {
      written.hashes.add(known(inst.batch.hash) ?? 0);
    } else {
      return false;
    }
  }
  const hashesOf = (pins: Set<number>): (number | undefined)[] => [...pins].map((pin) => pinHash.get(pin));
  const coupled = [...written.pins].some((pin) => read.pins.has(pin))
    || [...written.hashes].some((hash) => read.hashes.has(hash))
    || hashesOf(read.pins).some((hash) => hash === undefined || written.hashes.has(hash))
    || hashesOf(written.pins).some((hash) => hash === undefined || read.hashes.has(hash))
    || (read.memory && written.memory);
  const reads = read.pins.size + read.hashes.size + (read.memory ? 1 : 0) + (read.slots ? 1 : 0);
  return !coupled && reads > 0 && (written.memory || written.pins.size + written.hashes.size > 0);
};

const CONTROL = /^(j|jal|jr|yield|sleep|hcf|peek|b[a-z]+) /;

const replayedPasses = (lines: string[]): number => {
  const [first, steady, ...rest] = tickLengths(lines) ?? [];
  return first !== undefined && steady !== undefined && first + 1 === steady && rest.every((length) => length === steady) ? steady / lines.length : NaN;
};

export const withoutPause = (lines: string[]): string[] | undefined => {
  const last = lines.length - 1;
  const pause = lines[last - 1] ?? "";
  const body = lines.slice(0, last - 1);
  if (lines[last] !== "j 0" || body.some((line) => CONTROL.test(`${line} `))) {
    return undefined;
  }
  const wrap = /^beqz (\S+) -(\d+)$/.exec(pause);
  const counter = wrap?.[1];
  let passes = 1;
  if (wrap && counter) {
    const modulus = new RegExp(`^mod ${counter} ${counter} (\\d+)$`).exec(body.at(-1) ?? "");
    const adds = body.flatMap((line) => {
      const step = new RegExp(`^add ${counter} ${counter} (\\d+)$`).exec(line);
      return step ? [Number(step[1])] : [];
    });
    const pushes = counter === "sp" ? body.filter((line) => line.startsWith("push ")).length : 0;
    const stride = adds.reduce((sum, step) => sum + step, pushes);
    const assigned = body.filter((line) => line.split(" ")[1] === counter && !/^(s|sb|sbn|put|push) /.test(line)).length;
    passes = modulus && stride > 0 && assigned === adds.length + 1 && !body.some((line) => line.startsWith("pop ")) ? Number(modulus[1]) / stride : replayedPasses(lines);
    if (Number(wrap[2]) !== last || !Number.isInteger(passes)) {
      return undefined;
    }
  } else if (pause !== "yield") {
    return undefined;
  }
  const length = lines.length - 1;
  return (passes + 1) * length - 1 <= TICK_BUDGET ? [...body, "j 0"] : undefined;
};
