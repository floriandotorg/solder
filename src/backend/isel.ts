import { PICK, pureOps } from "../ic10/semantics";
import { Func, konst, operandKey, useCounts, vref, type DeviceRef, type Edge, type Inst, type Operand } from "../ir/ir";
import { CompileError } from "../lang/ast";
import { nanFreeVars, valueRanges, type Range } from "../opt/ranges";
import { game } from "../game";
import { booleanVars } from "../opt/fold";
import { tableReads, type TableRead } from "./indirect";
import { bandTest } from "./band";
import { adjacent, bisectLadders, thresholdTest, type Lookup } from "./ladder";
import { indirect, instUsesRegs, NAN_SENSITIVE, num, reg, SPARE, type MBlock, type MFunc, type MInst, type MOperand, type MTerm } from "./mir";

const COMPARE_TO_BRANCH: Record<string, string> = {
  slt: "lt",
  sgt: "gt",
  sle: "le",
  sge: "ge",
  seq: "eq",
  sne: "ne",
  sap: "ap",
  sna: "na",
  sltz: "ltz",
  sgtz: "gtz",
  slez: "lez",
  sgez: "gez",
  seqz: "eqz",
  snez: "nez",
  sapz: "apz",
  snaz: "naz",
  snan: "nan",
};

const operand = (o: Operand): MOperand => (o.k === "c" ? num(o.v) : reg(o.id));

const nameOf = (table: Record<string, number>, v: number): string | undefined => Object.entries(table).find(([, x]) => x === v)?.[0];

const named = (o: Operand, table: Record<string, number>): MOperand => {
  if (o.k !== "c") {
    return reg(o.id);
  }
  const text = nameOf(table, o.v);
  return text ? { k: "n", v: o.v, text } : num(o.v);
};

const lt = (o: Operand): MOperand => named(o, game.logicTypes);
const st = (o: Operand): MOperand => named(o, game.logicSlotTypes);
const bm = (o: Operand): MOperand => named(o, game.batchModes);
const rm = (o: Operand): MOperand => named(o, game.reagentModes);

const device = (dev: DeviceRef): MOperand => {
  switch (dev.k) {
    case "pin":
      return { k: "d", text: `d${dev.pin}` };
    case "self":
      return { k: "d", text: "db" };
    case "ref":
      return operand(dev.id);
  }
};

const selectInst = (inst: Inst, value: (o: Operand) => MOperand): MInst => {
  switch (inst.k) {
    case "op":
      return { op: inst.op, ops: [reg(inst.dst), ...inst.args.map(value)], def: inst.dst };
    case "rand":
      return { op: "rand", ops: [reg(inst.dst)], def: inst.dst };
    case "load":
      return { op: inst.dev.k === "ref" ? "ld" : "l", ops: [reg(inst.dst), device(inst.dev), lt(inst.prop)], def: inst.dst, ...(inst.fact ? { fact: inst.fact } : {}) };
    case "loadSlot":
      return { op: "ls", ops: [reg(inst.dst), device(inst.dev), operand(inst.slot), st(inst.prop)], def: inst.dst };
    case "loadReagent":
      return { op: "lr", ops: [reg(inst.dst), device(inst.dev), rm(inst.mode), operand(inst.hash)], def: inst.dst };
    case "loadBatch":
      return inst.batch.name
        ? { op: "lbn", ops: [reg(inst.dst), operand(inst.batch.hash), operand(inst.batch.name), lt(inst.prop), bm(inst.mode)], def: inst.dst }
        : { op: "lb", ops: [reg(inst.dst), operand(inst.batch.hash), lt(inst.prop), bm(inst.mode)], def: inst.dst };
    case "loadBatchSlot":
      return inst.batch.name
        ? { op: "lbns", ops: [reg(inst.dst), operand(inst.batch.hash), operand(inst.batch.name), operand(inst.slot), st(inst.prop), bm(inst.mode)], def: inst.dst }
        : { op: "lbs", ops: [reg(inst.dst), operand(inst.batch.hash), operand(inst.slot), st(inst.prop), bm(inst.mode)], def: inst.dst };
    case "devSet":
      return { op: "sdse", ops: [reg(inst.dst), device(inst.dev)], def: inst.dst };
    case "get":
      return { op: "get", ops: [reg(inst.dst), device(inst.dev), operand(inst.addr)], def: inst.dst };
    case "store":
      return { op: inst.dev.k === "ref" ? "sd" : "s", ops: [device(inst.dev), lt(inst.prop), value(inst.value)] };
    case "storeSlot":
      return { op: "ss", ops: [device(inst.dev), operand(inst.slot), st(inst.prop), value(inst.value)] };
    case "storeBatch":
      return inst.batch.name
        ? { op: "sbn", ops: [operand(inst.batch.hash), operand(inst.batch.name), lt(inst.prop), value(inst.value)] }
        : { op: "sb", ops: [operand(inst.batch.hash), lt(inst.prop), value(inst.value)] };
    case "storeBatchSlot":
      return { op: "sbs", ops: [operand(inst.batch.hash), operand(inst.slot), st(inst.prop), value(inst.value)] };
    case "put":
      return { op: "put", ops: [device(inst.dev), operand(inst.addr), value(inst.value)] };
    case "yield":
      return { op: "yield", ops: [] };
    case "sleep":
      return { op: "sleep", ops: [value(inst.seconds)] };
  }
};

export const sequentializeCopies = (copies: { dst: number; src: MOperand }[], fresh: () => number): MInst[] => {
  const pending = copies.filter((c) => !(c.src.k === "r" && c.src.id === c.dst));
  const result: MInst[] = [];
  const move = (dst: number, src: MOperand): MInst => ({ op: "move", ops: [reg(dst), src], def: dst });
  while (pending.length > 0) {
    const readyIndex = pending.findIndex((c) => !pending.some((o) => o !== c && o.src.k === "r" && o.src.id === c.dst));
    if (readyIndex >= 0) {
      const [ready] = pending.splice(readyIndex, 1);
      if (ready) {
        result.push(move(ready.dst, ready.src));
      }
      continue;
    }
    const [cycle] = pending;
    if (!cycle) {
      break;
    }
    const temp = fresh();
    result.push(move(temp, reg(cycle.dst)));
    for (const c of pending) {
      if (c.src.k === "r" && c.src.id === cycle.dst) {
        c.src = reg(temp);
      }
    }
  }
  return result;
};

const shareEqualityTests = (instructions: Inst[], uses: Map<number, number>): Inst[] => {
  if (!instructions.some((i) => i.k === "op" && (i.op === "sne" || i.op === "seqz"))) {
    return instructions;
  }
  const definitions = new Map<number, Extract<Inst, { k: "op" }>>();
  const comparisons = new Map<string, Extract<Inst, { k: "op" }>>();
  const key = (op: string, args: Operand[]) => op + args.map(operandKey).sort().join(",");
  for (const inst of instructions) {
    if (inst.k === "op") {
      definitions.set(inst.dst, inst);
      if (inst.op === "seq" || inst.op === "sne") {
        comparisons.set(key(inst.op, inst.args), inst);
      }
    }
  }
  const replacements = new Map<Inst, Inst>();
  const removed = new Set<Inst>();
  for (const inst of instructions) {
    if (inst.k !== "op" || (inst.op !== "and" && inst.op !== "or")) {
      continue;
    }
    for (const [test, other] of [inst.args, [...inst.args].reverse()]) {
      if (test?.k !== "v" || uses.get(test.id) !== 1 || other?.k !== "v") {
        continue;
      }
      const def = definitions.get(test.id);
      const flag = definitions.get(other.id);
      if (!def || !flag || !pureOps[flag.op]?.boolResult) {
        continue;
      }
      const original = def.args[0];
      if (def.op === "seqz" && original) {
        removed.add(def);
        const args = inst.op === "and" ? [original, konst(0), other] : [original, other, konst(1)];
        replacements.set(inst, { ...inst, op: "select", args });
        break;
      }
      if (def.op !== "seq" && def.op !== "sne") {
        continue;
      }
      const kept = comparisons.get(key(def.op === "seq" ? "sne" : "seq", def.args));
      if (!kept || removed.has(kept)) {
        continue;
      }
      if (instructions.indexOf(kept) > instructions.indexOf(def)) {
        replacements.set(def, kept);
        removed.add(kept);
      } else {
        removed.add(def);
      }
      const args = inst.op === "and" ? [vref(kept.dst), konst(0), other] : [vref(kept.dst), other, konst(1)];
      replacements.set(inst, { ...inst, op: "select", args });
      uses.set(kept.dst, (uses.get(kept.dst) ?? 0) + 1);
      break;
    }
  }
  return instructions.filter((i) => !removed.has(i)).map((i) => replacements.get(i) ?? i);
};

const comparison = (i: Inst | undefined) => {
  const test = thresholdTest(i);
  return test ? { inst: test.inst, x: { k: "v" as const, id: test.x }, limit: test.limit, below: test.below, strict: test.strict } : undefined;
};

const selectThresholds = (instructions: Inst[], uses: Map<number, number>, finite: (id: number) => boolean): Inst[] => {
  if (!instructions.some((i) => i.k === "op" && (i.op === "select" || i.op === "and"))) {
    return instructions;
  }
  const defs = new Map<number, Inst>();
  const removed = new Set<Inst>();
  const result: Inst[] = [];
  const single = (o: Operand | undefined): Inst | undefined => (o?.k === "v" && uses.get(o.id) === 1 ? defs.get(o.id) : undefined);
  const range = (left: ReturnType<typeof comparison>, right: ReturnType<typeof comparison>): [number, number] | undefined => {
    if (!left || !right || left.x.id !== right.x.id || left.below === right.below) {
      return undefined;
    }
    const [low, high] = left.below ? [right, left] : [left, right];
    const lo = low.strict ? adjacent(low.limit, true) : low.limit;
    const hi = high.strict ? adjacent(high.limit, false) : high.limit;
    return lo <= hi && !(low.strict && low.limit === 0) && !(high.strict && high.limit === 0) ? [lo, hi] : undefined;
  };
  for (const inst of instructions) {
    if (inst.k === "op") {
      defs.set(inst.dst, inst);
    }
    if (inst.k === "op" && (inst.op === "select" || inst.op === "and")) {
      const [a, b] = inst.args.slice(-2);
      const left = comparison(single(a));
      const right = comparison(single(b));
      const bounds = inst.op === "and" ? range(left, right) : undefined;
      const band = left && bounds && finite(left.x.id) ? bandTest(...bounds) : undefined;
      if (left && right && band) {
        removed.add(left.inst);
        removed.add(right.inst);
        result.push({ ...inst, op: "sap", args: [left.x, konst(band.center), konst(band.tolerance)] });
        continue;
      }
      if (left && right && bounds) {
        removed.add(left.inst);
        removed.add(right.inst);
        result.push({ ...inst, op: "clamp", dst: left.inst.dst, args: [left.x, konst(bounds[0]), konst(bounds[1])] });
        result.push({ ...inst, op: "seq", args: [left.x, vref(left.inst.dst)] });
        continue;
      }
      const nested = inst.op === "and" ? [[a, b], [b, a]].flatMap(([outer, rest]) => {
        const first = comparison(single(outer));
        const inner = single(rest);
        if (!first || inner?.k !== "op" || inner.op !== "and" || removed.has(inner)) {
          return [];
        }
        const [c, d] = inner.args;
        return [[c, d], [d, c]].flatMap(([partner, other]) => {
          const second = comparison(single(partner));
          const limits = range(first, second);
          return second && other && limits && !removed.has(second.inst) ? [{ first, second, inner, other, limits }] : [];
        });
      })[0] : undefined;
      if (nested) {
        const { first, second, inner, other, limits } = nested;
        removed.add(first.inst);
        removed.add(second.inst);
        removed.add(inner);
        const joined = finite(first.x.id) ? bandTest(...limits) : undefined;
        if (joined) {
          result.push({ ...inst, op: "sap", dst: second.inst.dst, args: [first.x, konst(joined.center), konst(joined.tolerance)] });
          result.push({ ...inst, args: [vref(second.inst.dst), other] });
          continue;
        }
        result.push({ ...inst, op: "clamp", dst: first.inst.dst, args: [first.x, konst(limits[0]), konst(limits[1])] });
        result.push({ ...inst, op: "seq", dst: second.inst.dst, args: [first.x, vref(first.inst.dst)] });
        result.push({ ...inst, args: [vref(second.inst.dst), other] });
        continue;
      }
      const flag = inst.op === "select" ? inst.args[0] : undefined;
      if (flag && left && right && left.x.id === right.x.id && left.below === right.below
        && (left.strict === right.strict || left.limit !== 0 || right.limit !== 0)) {
        const strict = left.limit === 0 ? left.strict : right.strict;
        const bound = (c: typeof left) => konst(c.strict === strict ? c.limit : adjacent(c.limit, c.below === strict));
        const op = left.below ? (strict ? "slt" : "sle") : (strict ? "sgt" : "sge");
        removed.add(left.inst);
        removed.add(right.inst);
        result.push({ ...inst, dst: left.inst.dst, args: [flag, bound(left), bound(right)] });
        result.push({ ...inst, op, args: [left.x, vref(left.inst.dst)] });
        continue;
      }
    }
    result.push(inst);
  }
  return result.filter((i) => !removed.has(i));
};

const holdState = (instructions: Inst[], uses: Map<number, number>, bools: Set<number>, fresh: () => number): Inst[] | undefined => {
  const defs = new Map<number, Inst>();
  for (const inst of instructions) {
    if (inst.k === "op") {
      defs.set(inst.dst, inst);
    }
  }
  for (const inst of instructions) {
    const [state, kept, entered] = inst.k === "op" && inst.op === "select" ? inst.args : [];
    const inverted = kept?.k === "v" && uses.get(kept.id) === 1 ? defs.get(kept.id) : undefined;
    const [left] = inverted?.k === "op" && inverted.op === "seqz" ? inverted.args : [];
    const leave = comparison(left?.k === "v" ? defs.get(left.id) : undefined);
    const enter = comparison(entered?.k === "v" && uses.get(entered.id) === 1 ? defs.get(entered.id) : undefined);
    if (inst.k !== "op" || state?.k !== "v" || !bools.has(state.id) || uses.get(state.id) !== 1 || !inverted || !left || !entered || !leave || !enter
      || leave.x.id !== enter.x.id || leave.below === enter.below) {
      continue;
    }
    const [low, high] = enter.below ? [enter, leave] : [leave, enter];
    if (!(low.limit < high.limit || (low.limit === high.limit && (low.strict || high.strict)))) {
      continue;
    }
    const joined = fresh();
    bools.add(joined);
    uses.set(joined, 1);
    return instructions.flatMap((other): Inst[] => {
      if (other === inverted) {
        return [];
      }
      return other === inst
        ? [{ k: "op", op: "or", dst: joined, args: [state, entered] }, { k: "op", op: "select", dst: inst.dst, args: [left, konst(0), vref(joined)] }]
        : [other];
    });
  }
  return undefined;
};

const MAX_WRITE_SIZE = 200;

export type Features = { ladders: boolean; tables: boolean; lookups: boolean; writes?: boolean; detach?: boolean };

const renamed = (inst: MInst, from: number, to: number): MInst => {
  const swap = (id: number): number => (id === from ? to : id);
  return {
    ...inst,
    ops: inst.ops.map((o) => (o.k === "r" ? reg(swap(o.id)) : o.k === "x" ? indirect(swap(o.id), o.table.map(swap)) : o)),
    ...(inst.def === undefined ? {} : { def: swap(inst.def) }),
  };
};

const shiftEarly = (insts: MInst[], copies: MInst[], params: Set<number>): MInst[] | undefined => {
  const source = (copy: MInst): number | undefined => (copy.ops[1]?.k === "r" ? copy.ops[1].id : undefined);
  const produced = copies.filter((copy) => !params.has(source(copy) ?? -1));
  const [last] = produced;
  const value = last ? source(last) : undefined;
  const state = last?.def;
  const start = insts.findIndex((inst) => inst.def === value);
  const shifts = copies.filter((copy) => copy !== last);
  if (produced.length !== 1 || value === undefined || state === undefined || start < 0 || shifts.length === 0 || copies.some((copy) => !params.has(copy.def ?? -1) || source(copy) === undefined)) {
    return undefined;
  }
  const replaced = new Set([state, ...shifts.flatMap((copy) => (copy.def === undefined ? [] : [copy.def]))]);
  const defines = (inst: MInst, id: number): boolean => inst.def === id || inst.keeps === id;
  const reads = (inst: MInst): boolean => instUsesRegs(inst).some((id) => replaced.has(id));
  const from = insts.findLastIndex(reads) + 1;
  if (from > start || insts.some((inst, n) => [...replaced].some((id) => defines(inst, id)) || (n > start && defines(inst, value)) || inst.op === SPARE)) {
    return undefined;
  }
  return [...insts.slice(0, from), ...shifts, ...insts.slice(from, start), ...insts.slice(start).map((inst) => renamed(inst, value, state))];
};

const isNegativeZero = (o: MOperand): boolean => o.k === "n" && Object.is(o.v, -0);

const negativeZero = (id: number): MInst => ({ op: "mul", ops: [reg(id), num(0), num(-1)], def: id });

const materializeNegativeZero = (block: MBlock, fresh: () => number): MInst[] => {
  const insts = block.insts.flatMap((inst): MInst[] => {
    if (!inst.ops.some(isNegativeZero)) {
      return [inst];
    }
    if (inst.op === "move" && inst.def !== undefined) {
      return [negativeZero(inst.def)];
    }
    const id = fresh();
    return [negativeZero(id), { ...inst, ops: inst.ops.map((o) => (isNegativeZero(o) ? reg(id) : o)) }];
  });
  if (block.term.k === "branch") {
    block.term = { ...block.term, ops: block.term.ops.map((o) => (isNegativeZero(o) ? num(0) : o)) };
  }
  return insts;
};

const pickReads = (func: Func, uses: Map<number, number>, held: (value: number) => number): Map<number, TableRead> => {
  const reads = new Map<number, TableRead>();
  for (const block of func.blocks.values()) {
    for (const [position, inst] of block.insts.entries()) {
      if (inst.k !== "op" || inst.op !== PICK) {
        continue;
      }
      const [index, ...entries] = inst.args.map((o, n) => (o.k === "v" ? o.id : n > 0 && Number.isFinite(o.v) ? held(o.v) : undefined));
      const table = entries.flatMap((id) => (id === undefined ? [] : [id]));
      const readers = block.insts.slice(position + 1).flatMap((other) => (other.k === "op" && other.op !== PICK ? other.args : []))
        .filter((o) => o.k === "v" && o.id === inst.dst).length;
      if (index === undefined || table.length !== entries.length || table.length < 2 || new Set([index, ...table]).size !== table.length + 1
        || readers !== (uses.get(inst.dst) ?? 0)) {
        throw new CompileError("a state lookup cannot be read through a register table");
      }
      reads.set(inst.dst, { index, table });
    }
  }
  return reads;
};

export const selectInstructions = (func: Func, optimize = true, features: Features = { ladders: false, tables: false, lookups: false }): { mfunc: MFunc; applied: Features } => {
  const uses = useCounts(func);
  const nanFree = nanFreeVars(func);
  let nextReg = Math.max(0, ...[...func.blocks.values()].flatMap((b) => [...b.params, ...b.insts.flatMap((i) => ("dst" in i ? [i.dst] : []))])) + 1;
  let nextBlock = Math.max(0, ...func.blocks.keys()) + 1;
  const fresh = (): number => {
    const id = nextReg;
    ++nextReg;
    return id;
  };
  const mfunc: MFunc = { entry: func.entry, blocks: new Map(), nextReg: 0, nextBlock: 0 };
  const copiesFor = (edge: Edge): MInst[] => {
    const target = func.block(edge.block);
    return sequentializeCopies(
      target.params.map((p, n) => ({ dst: p, src: operand(edge.args[n] ?? { k: "c", v: 0 }) })),
      fresh,
    );
  };
  const applied: Features = { ladders: false, tables: false, lookups: false, writes: false };
  const lowered = new Map<number, Inst[]>();
  const lookup: Lookup | undefined = features.lookups ? { nanFree, used: false } : undefined;
  let ranges: Map<number, Range> | undefined;
  const finite = (id: number): boolean => {
    ranges ??= valueRanges(func);
    const range = ranges.get(id);
    return range !== undefined && range.lo > -Infinity && range.hi < Infinity;
  };
  for (const block of func.blocks.values()) {
    const shared = optimize ? shareEqualityTests(block.insts, uses) : block.insts;
    const bisected = optimize && features.ladders ? bisectLadders(shared, uses, fresh, lookup) : shared;
    applied.ladders ||= bisected !== shared;
    applied.lookups ||= lookup?.used ?? false;
    lowered.set(block.id, optimize ? selectThresholds(bisected, uses, finite) : bisected);
  }
  const pinned = new Map<number, number>();
  const held = (value: number): number => {
    const id = [...pinned].find(([, other]) => Object.is(other, value))?.[0] ?? fresh();
    pinned.set(id, value);
    return id;
  };
  let reads = pickReads(func, uses, held);
  let kept = pinned;
  if (optimize && features.tables) {
    const shadow = new Func();
    shadow.entry = func.entry;
    for (const block of func.blocks.values()) {
      shadow.blocks.set(block.id, { ...block, insts: lowered.get(block.id) ?? block.insts });
    }
    const found = tableReads(shadow, fresh, features.detach);
    reads = new Map([...reads, ...found.reads]);
    kept = new Map([...pinned, ...found.constants]);
    applied.tables = found.reads.size > 0;
    applied.detach = found.detachable;
    for (const [id, insts] of lowered) {
      lowered.set(id, insts.filter((i) => !found.removed.has(i)));
    }
  }
  for (const [id, insts] of lowered) {
    lowered.set(id, insts.filter((i) => !(i.k === "op" && i.op === PICK)));
  }
  const value = (o: Operand): MOperand => {
    const read = o.k === "v" ? reads.get(o.id) : undefined;
    return read ? indirect(read.index, read.table) : operand(o);
  };
  const compact = [...func.blocks.values()].reduce((sum, block) => sum + block.insts.length, 0) <= MAX_WRITE_SIZE;
  const bools = optimize && features.writes && compact ? booleanVars(func) : new Set<number>();
  const settled = new Set([...reads.values()].flatMap((read) => [read.index, ...read.table]));
  let fusions = 0;
  for (const block of func.blocks.values()) {
    const given = lowered.get(block.id) ?? block.insts;
    const held = bools.size > 0 && fusions === 0 ? holdState(given, uses, bools, fresh) : undefined;
    const source = held ?? given;
    const producers = new Map<Inst, { producer: Inst; state: number; into: number }>();
    const fused = new Set<Inst>();
    for (const [position, inst] of source.entries()) {
      const [a, b] = inst.k === "op" && (inst.op === "or" || inst.op === "and") && inst.args.length === 2 ? inst.args : [];
      if (inst.k !== "op" || a?.k !== "v" || b?.k !== "v" || !bools.has(a.id) || !bools.has(b.id) || reads.has(inst.dst) || fusions > 0) {
        continue;
      }
      const defined = (id: number): number => source.findIndex((other) => "dst" in other && other.dst === id);
      const pairs = defined(a.id) >= defined(b.id) ? [[a.id, b.id], [b.id, a.id]] : [[b.id, a.id], [a.id, b.id]];
      for (const [state, fresh] of pairs) {
        const producer = source.find((other, n) => n < position && other.k === "op" && other.dst === fresh);
        if (state === undefined || fresh === undefined || producer?.k !== "op" || fused.has(producer) || uses.get(fresh) !== 1 || uses.get(state) !== 1
          || settled.has(state) || settled.has(fresh) || reads.has(state) || reads.has(fresh) || producer.args.some((o) => o.k === "v" && reads.has(o.id))) {
          continue;
        }
        producers.set(inst, { producer, state, into: inst.dst });
        fused.add(producer);
        ++fusions;
        break;
      }
    }
    const insts = source.flatMap((inst): MInst[] => {
      if (fused.has(inst)) {
        return [];
      }
      const fusion = producers.get(inst);
      if (!fusion || inst.k !== "op") {
        return [selectInst(inst, value)];
      }
      const spare = fresh();
      const selected = selectInst(fusion.producer, value);
      const table = inst.op === "or" ? [fusion.state, spare] : [spare, fusion.state];
      applied.writes = true;
      return [
        { op: SPARE, ops: [reg(spare)], def: spare },
        { ...selected, ops: [indirect(fusion.state, table), ...selected.ops.slice(1)], def: fusion.into, keeps: fusion.state },
      ];
    });
    let term: MTerm;
    const t = block.term;
    if (t.k === "halt") {
      term = { k: "halt" };
    } else if (t.k === "jump") {
      const copies = copiesFor(t.edge);
      const early = optimize && t.edge.block === block.id ? shiftEarly(insts, copies, new Set(block.params)) : undefined;
      insts.splice(0, insts.length, ...(early ?? [...insts, ...copies]));
      term = { k: "jump", target: t.edge.block };
    } else {
      const edgeTarget = (edge: Edge): number => {
        const copies = copiesFor(edge);
        if (copies.length === 0) {
          return edge.block;
        }
        const id = nextBlock;
        ++nextBlock;
        mfunc.blocks.set(id, { id, insts: copies, term: { k: "jump", target: edge.block } });
        return id;
      };
      const thenTarget = edgeTarget(t.then);
      const elseTarget = edgeTarget(t.else);
      term = fuseBranch(t.cond, insts, uses, nanFree, thenTarget, elseTarget);
    }
    mfunc.blocks.set(block.id, { id: block.id, insts, term });
  }
  mfunc.blocks.get(func.entry)?.insts.unshift(...[...kept].map(([id, v]): MInst => ({ op: "move", ops: [reg(id), { k: "n", v }], def: id })));
  for (const block of mfunc.blocks.values()) {
    block.insts = materializeNegativeZero(block, fresh);
  }
  mfunc.nextReg = nextReg;
  mfunc.nextBlock = nextBlock;
  return { mfunc, applied };
};

const fuseBranch = (cond: Operand, insts: MInst[], uses: Map<number, number>, nanFree: Set<number>, then: number, otherwise: number): MTerm => {
  if (cond.k === "c") {
    return { k: "jump", target: cond.v !== 0 ? then : otherwise };
  }
  const index = insts.findIndex((i) => i.def === cond.id);
  const def = insts[index];
  if (def && (uses.get(cond.id) ?? 0) === 1) {
    const branch = COMPARE_TO_BRANCH[def.op];
    if (branch) {
      insts.splice(index, 1);
      const ops = def.ops.slice(1);
      const invertible = !NAN_SENSITIVE.has(branch) || ops.every((o) => (o.k === "r" ? nanFree.has(o.id) : o.k === "n" && !Number.isNaN(o.v)));
      return { k: "branch", cond: branch, ops, then, else: otherwise, invertible };
    }
    if (def.op === "sdse") {
      insts.splice(index, 1);
      return { k: "branch", cond: "dse", ops: def.ops.slice(1), then, else: otherwise, invertible: true };
    }
  }
  return { k: "branch", cond: "nez", ops: [reg(cond.id)], then, else: otherwise, invertible: true };
};
