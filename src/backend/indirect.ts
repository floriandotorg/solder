import { instDst, instUses, konst, termUses, useCounts, type Block, type Func, type Inst, type Operand } from "../ir/ir";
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

type Lookup = { flag: Operand; choices: [Operand, Operand]; ranged: boolean };

const lookups = (inst: Op, bools: Set<number>): Lookup[] => {
  const [first, second, third] = inst.args;
  if (!first) {
    return [];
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

export const tableReads = (func: Func, fresh?: () => number): { reads: Map<number, TableRead>; removed: Set<Inst>; constants: Map<number, number> } => {
  const reads = new Map<number, TableRead>();
  const removed = new Set<Inst>();
  const constants = new Map<number, number>();
  const entry = func.blocks.get(func.entry);
  const start = entry?.term.k === "jump" && entry.insts.length === 0 && entry.term.edge.args.length === 0 ? entry.term.edge.block : undefined;
  const spare = !!fresh && start !== undefined && start !== func.entry && func.blocks.get(start)?.params.length === 0
    && [...func.blocks.values()].every((b) => b.term.k !== "halt" && !termUses(b.term).length);
  const candidates = [...func.blocks.values()].some((b) => b.insts.some((i) => i.k === "op" && ["select", "seqz", "and", "or"].includes(i.op)));
  if (!candidates) {
    return { reads, removed, constants };
  }
  const uses = useCounts(func);
  const bools = booleanVars(func);
  let ranges: Map<number, Range> | undefined;
  const slots = new Map<number, number>();
  for (const block of func.blocks.values()) {
    let span: ((id: number, reader: number) => Span) | undefined;
    const held: Span[][] = [[], []];
    const consider = (inst: Op, position: number, { flag, choices, ranged }: Lookup): boolean => {
      if (flag.k !== "v" || !bools.has(flag.id) || uses.get(inst.dst) !== 1 || reads.has(flag.id) || slots.has(inst.dst)) {
        return false;
      }
      const reader = block.insts.findIndex((other, n) => n > position && readsValue(other, inst.dst));
      const consumer = block.insts[reader];
      if (!consumer) {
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
        if (Object.is(arm.v, slot) && free(flag.id, slot)) {
          table.push(flag.id);
          continue;
        }
        const other = choices[1 - slot];
        if (spare && fresh && constants.size === 0 && other?.k === "v" && Number.isFinite(arm.v) && !Object.is(arm.v, -0)
          && !clampedStore(consumer) && held[slot]?.length === 0 && block.id === start) {
          kept = { id: fresh(), value: arm.v, slot };
          table.push(kept.id);
          continue;
        }
        if (!ranged || !clampedStore(consumer)) {
          continue;
        }
        ranges ??= valueRanges(func);
        const stored = storeBool(arm.v);
        const fits = available.filter((id) => id !== flag.id && !table.includes(id) && free(id, slot) && storesAs(ranges?.get(id), stored));
        const chosen = fits.find((id) => slots.get(id) === slot) ?? fits[fits.length - 1] ?? (storeBool(slot) === stored && free(flag.id, slot) ? flag.id : undefined);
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
      return true;
    };
    block.insts.forEach((inst, position) => {
      if (inst.k === "op") {
        lookups(inst, bools).some((lookup) => consider(inst, position, lookup));
      }
    });
  }
  return { reads, removed, constants };
};
