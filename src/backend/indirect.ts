import { PICK, pureOps } from "../ic10/semantics";
import { instDst, instUses, konst, termEdges, termUses, useCounts, type Block, type Func, type Inst, type Operand } from "../ir/ir";
import { booleanVars } from "../opt/fold";
import { valueRanges, type Range } from "../opt/ranges";
import { CLAMPED_PROPS, storeBool } from "../opt/superopt";

export type TableRead = { index: number; table: number[] };

type Op = Extract<Inst, { k: "op" }>;

const readsValue = (inst: Inst, id: number): boolean => {
  const is = (o: Operand): boolean => o.k === "v" && o.id === id;
  switch (inst.k) {
    case "op":
      return inst.args.some(is);
    case "store":
    case "storeSlot":
    case "storeBatch":
    case "storeBatchSlot":
    case "put":
      return is(inst.value);
    case "sleep":
      return is(inst.seconds);
    default:
      return false;
  }
};

const clampedStore = (inst: Inst): boolean =>
  (inst.k === "store" || inst.k === "storeBatch") && inst.prop.k === "c" && CLAMPED_PROPS.has(inst.prop.v);

const storesAs = (range: Range | undefined, stored: number): boolean =>
  range !== undefined && !range.nan && range.lo <= range.hi && storeBool(range.lo) === stored && storeBool(range.hi) === stored;

type Lookup = { flag: Operand; choices: [Operand, Operand]; ranged: boolean; through?: Op[] };

const MAX_DERIVATION = 3;

const derivedChoices = (inst: Op, bools: Set<number>, defs: Map<number, Op>): Lookup[] => {
  const steps: Op[] = [];
  let picked: Op | undefined = inst;
  while (picked && picked.op !== "select") {
    const inputs: Operand[] = picked.args.filter((o) => o.k === "v");
    const [input] = inputs;
    if (steps.length === MAX_DERIVATION || inputs.length !== 1 || input?.k !== "v" || !pureOps[picked.op]) {
      return [];
    }
    steps.push(picked);
    picked = defs.get(input.id);
  }
  const [flag, yes, no] = picked?.args ?? [];
  if (!picked || steps.length === 0 || !flag || !yes || !no) {
    return [];
  }
  const derive = (start: number): number | undefined => {
    try {
      return steps.reduceRight((value, step) => pureOps[step.op]?.eval(step.args.map((o) => (o.k === "c" ? o.v : value))) ?? NaN, start);
    } catch {
      return undefined;
    }
  };
  const derived = (arm: Operand): Operand | undefined => {
    if (arm.k === "c") {
      const value = derive(arm.v);
      return value === undefined ? undefined : konst(value);
    }
    const off = derive(0);
    const on = derive(1);
    if (!bools.has(arm.id) || off === undefined || on === undefined) {
      return undefined;
    }
    return Object.is(off, 0) && on === 1 ? arm : Object.is(off, on) ? konst(off) : undefined;
  };
  const low = derived(no);
  const high = derived(yes);
  return low && high ? [{ flag, choices: [low, high], ranged: true, through: [...steps.slice(1), picked] }] : [];
};

const lookups = (inst: Op, bools: Set<number>, defs: Map<number, Op>): Lookup[] => {
  const [first, second, third] = inst.args;
  if (!first) {
    return [];
  }
  const derived = derivedChoices(inst, bools, defs);
  if (derived.length > 0) {
    return derived;
  }
  if (inst.op === "seqz") {
    return [{ flag: first, choices: [konst(1), konst(0)], ranged: true }];
  }
  if (inst.op === "select") {
    return second && third ? [{ flag: first, choices: [third, second], ranged: true }] : [];
  }
  const truth = (o: Operand | undefined): o is Operand => o?.k === "v" && bools.has(o.id);
  if ((inst.op !== "and" && inst.op !== "or") || !truth(first) || !truth(second) || inst.args.length !== 2) {
    return [];
  }
  const gate = (flag: Operand, other: Operand): Lookup => ({ flag, choices: inst.op === "and" ? [konst(0), other] : [other, konst(1)], ranged: false });
  return [gate(first, second), gate(second, first)];
};

type Span = { id: number; from: number; to: number };

const spans = (func: Func, block: Block): ((id: number, reader: number) => Span) => {
  const defined = new Map<number, number>();
  const last = new Map<number, number>();
  const note = (o: Operand, position: number): void => {
    if (o.k === "v") {
      last.set(o.id, Math.max(last.get(o.id) ?? -1, position));
    }
  };
  block.insts.forEach((inst, position) => {
    const dst = instDst(inst);
    if (dst !== undefined) {
      defined.set(dst, position);
    }
    instUses(inst).forEach((o) => note(o, position));
  });
  termUses(block.term).forEach((o) => note(o, Infinity));
  for (const other of func.blocks.values()) {
    if (other !== block) {
      [...other.insts.flatMap(instUses), ...termUses(other.term)].forEach((o) => note(o, Infinity));
    }
  }
  return (id, reader) => ({ id, from: defined.get(id) ?? -1, to: Math.max(last.get(id) ?? -1, reader) });
};

const zeroStartedStates = (func: Func): Map<number, number[]> => {
  const entry = func.blocks.get(func.entry);
  const first = entry?.term.k === "jump" ? entry.term.edge : undefined;
  const zeroed = (first ? func.blocks.get(first.block)?.params ?? [] : []).filter((_, n) => {
    const initial = first?.args[n];
    return initial?.k === "c" && Object.is(initial.v, 0);
  });
  const states = new Map(zeroed.map((param): [number, number[]] => [param, [param]]));
  for (const block of func.blocks.values()) {
    for (const edge of termEdges(block.term)) {
      func.blocks.get(edge.block)?.params.forEach((param, n) => {
        const passed = edge.args[n];
        if (passed?.k === "v") {
          states.get(param)?.push(passed.id);
        }
      });
    }
  }
  return states;
};

export type TableReads = { reads: Map<number, TableRead>; removed: Set<Inst>; constants: Map<number, number>; detachable: boolean };

export const tableReads = (func: Func, fresh?: () => number, detach = false): TableReads => {
  const reads = new Map<number, TableRead>();
  const removed = new Set<Inst>();
  const constants = new Map<number, number>();
  let detachable = false;
  let states: Map<number, number[]> | undefined;
  const carried = (id: number): boolean => [...(states ??= zeroStartedStates(func)).values()].some((ids) => ids.includes(id));
  const entry = func.blocks.get(func.entry);
  const start = entry?.term.k === "jump" && entry.insts.length === 0 && entry.term.edge.args.length === 0 ? entry.term.edge.block : undefined;
  const spare = !!fresh && start !== undefined && start !== func.entry && func.blocks.get(start)?.params.length === 0
    && [...func.blocks.values()].every((b) => b.term.k !== "halt" && !termUses(b.term).length);
  const candidates = [...func.blocks.values()].some((b) => b.insts.some((i) => i.k === "op" && ["select", "seqz", "and", "or"].includes(i.op)));
  if (!candidates) {
    return { reads, removed, constants, detachable };
  }
  const uses = useCounts(func);
  const bools = booleanVars(func);
  const defs = new Map([...func.blocks.values()].flatMap((b) => b.insts.flatMap((i): [number, Op][] => (i.k === "op" ? [[i.dst, i]] : []))));
  let ranges: Map<number, Range> | undefined;
  const slots = new Map<number, number>();
  for (const block of func.blocks.values()) {
    let span: ((id: number, reader: number) => Span) | undefined;
    const held: Span[][] = [[], []];
    for (const inst of block.insts) {
      if (inst.k === "op" && inst.op === PICK) {
        inst.args.slice(1).forEach((o, slot) => {
          if (o.k === "v") {
            slots.set(o.id, slot);
            held[slot]?.push({ id: o.id, from: -1, to: Infinity });
          }
        });
      }
    }
    const consider = (inst: Op, position: number, { flag, choices, ranged, through }: Lookup): boolean => {
      if (flag.k !== "v" || !bools.has(flag.id) || uses.get(inst.dst) !== 1 || reads.has(flag.id) || slots.has(inst.dst)) {
        return false;
      }
      const reader = block.insts.findIndex((other, n) => n > position && readsValue(other, inst.dst));
      const consumer = block.insts[reader];
      if (!consumer || (consumer.k === "op" && consumer.op === PICK)) {
        return false;
      }
      span ??= spans(func, block);
      const occupy = span;
      const available = [...block.params, ...block.insts.slice(0, reader).flatMap((i) => (removed.has(i) || i === inst ? [] : (instDst(i) ?? [])))];
      const free = (id: number, slot: number): boolean => {
        const wanted = occupy(id, reader);
        return (slots.get(id) ?? slot) === slot && !reads.has(id)
          && !held[slot]?.some((other) => other.id !== id && other.from < wanted.to && wanted.from < other.to);
      };
      const table: number[] = [];
      let kept: { id: number; value: number; slot: number } | undefined;
      for (const [slot, arm] of choices.entries()) {
        if (arm.k === "v") {
          if (free(arm.id, slot)) {
            table.push(arm.id);
          }
          continue;
        }
        const fitting = (): number[] => {
          ranges ??= valueRanges(func);
          const stored = storeBool(arm.v);
          return available.filter((id) => id !== flag.id && !table.includes(id) && free(id, slot) && storesAs(ranges?.get(id), stored));
        };
        const own = Object.is(arm.v, slot) && free(flag.id, slot);
        const released = own && clampedStore(consumer) && carried(flag.id) && fitting().length > 0;
        detachable ||= released;
        if (own && !(detach && released)) {
          table.push(flag.id);
          continue;
        }
        const other = choices[1 - slot];
        if (!own && spare && fresh && constants.size === 0 && other?.k === "v" && Number.isFinite(arm.v) && !Object.is(arm.v, -0)
          && !clampedStore(consumer) && held[slot]?.length === 0 && block.id === start) {
          kept = { id: fresh(), value: arm.v, slot };
          table.push(kept.id);
          continue;
        }
        if (!(ranged || own) || !clampedStore(consumer)) {
          continue;
        }
        const fits = fitting();
        const chosen = fits.find((id) => slots.get(id) === slot) ?? fits[fits.length - 1] ?? (storeBool(slot) === storeBool(arm.v) && free(flag.id, slot) ? flag.id : undefined);
        if (chosen !== undefined) {
          table.push(chosen);
        }
      }
      const [low, high] = table;
      if (table.length !== 2 || low === high) {
        return false;
      }
      if (kept) {
        constants.set(kept.id, kept.value);
      }
      table.forEach((id, slot) => {
        slots.set(id, slot);
        const wanted = id === kept?.id ? { id, from: -1, to: Infinity } : occupy(id, reader);
        const own = held[slot]?.find((other) => other.id === id);
        if (own) {
          own.to = Math.max(own.to, wanted.to);
        } else {
          held[slot]?.push(wanted);
        }
      });
      reads.set(inst.dst, { index: flag.id, table });
      removed.add(inst);
      const unshared = through?.findIndex((step) => uses.get(step.dst) !== 1) ?? 0;
      through?.slice(0, unshared < 0 ? through.length : unshared).filter((step) => !slots.has(step.dst)).forEach((step) => removed.add(step));
      return true;
    };
    block.insts.forEach((inst, position) => {
      if (inst.k === "op") {
        lookups(inst, bools, defs).some((lookup) => consider(inst, position, lookup));
      }
    });
  }
  const pinned = [...(states?.values() ?? [])].every((ids) => ids.some((id) => slots.has(id)));
  return { reads, removed, constants, detachable: detachable && pinned };
};
