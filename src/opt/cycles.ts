import { pureOps } from "../ic10/semantics";
import { instUses, konst, termEdges, vref, type Func, type Inst, type Operand } from "../ir/ir";
import { valueSets } from "./fold";
import { CLAMPED_PROPS, packedTable, storeBool } from "./superopt";

type Def = Extract<Inst, { k: "op" }>;

type Counter = {
  next: number;
  orbit: number[];
  roots: Set<number>;
  replaced: Set<number>;
  evaluate: (id: number, value: number) => number | undefined;
};

const MAX_TABLE_STATES = 8;
const MAX_SCALED_STATES = 4096;
const SWITCH_ON = 1 - 2 ** -25;

const counterAt = (func: Func, defs: Map<number, Def>, target: number, index: number, param: number, limit: number): Counter | undefined => {
  const blocks = [...func.blocks.values()];
  const incoming = blocks.flatMap((block) => termEdges(block.term).filter((edge) => edge.block === target).map((edge) => edge.args[index]));
  const [start] = incoming.flatMap((o) => (o?.k === "c" ? [o.v] : []));
  const [next] = incoming.flatMap((o) => (o?.k === "v" ? [o.id] : []));
  if (start === undefined || next === undefined || next === param
    || incoming.some((o) => !o || (o.k === "c" ? !Object.is(o.v, start) : o.id !== next))) {
    return undefined;
  }
  const known = new Map<number, boolean>([[param, true]]);
  const only = (id: number): boolean => {
    const cached = known.get(id);
    if (cached !== undefined) {
      return cached;
    }
    const def = defs.get(id);
    const result = !!def && def.args.some((a) => a.k === "v") && def.args.every((a) => a.k === "c" || only(a.id));
    known.set(id, result);
    return result;
  };
  const evaluate = (id: number, value: number): number | undefined => {
    if (id === param) {
      return value;
    }
    const def = defs.get(id);
    const args = def?.args.map((a) => (a.k === "c" ? a.v : evaluate(a.id, value)));
    if (!def || !args || args.some((a) => a === undefined)) {
      return undefined;
    }
    try {
      return pureOps[def.op]?.eval(args.map((a) => a ?? NaN));
    } catch {
      return undefined;
    }
  };
  if (!only(next)) {
    return undefined;
  }
  const orbit = [start];
  const seen = new Set(orbit);
  let state = evaluate(next, start);
  while (state !== undefined && !seen.has(state)) {
    orbit.push(state);
    seen.add(state);
    if (orbit.length > limit) {
      return undefined;
    }
    state = evaluate(next, state);
  }
  if (state === undefined || !Object.is(state, start) || orbit.length < 3) {
    return undefined;
  }
  const roots = new Set<number>();
  const visit = (o: Operand, consumer?: Inst): void => {
    if (o.k === "v" && only(o.id) && !(consumer?.k === "op" && only(consumer.dst))) {
      roots.add(o.id);
    }
  };
  for (const block of blocks) {
    for (const inst of block.insts) {
      instUses(inst).forEach((o) => visit(o, inst));
    }
    if (block.term.k === "branch") {
      visit(block.term.cond);
    }
    for (const edge of termEdges(block.term)) {
      edge.args.forEach((o, n) => {
        if (!(edge.block === target && n === index)) {
          visit(o);
        }
      });
    }
  }
  if (roots.has(param) || roots.has(next)) {
    return undefined;
  }
  const replaced = new Set<number>();
  const collect = (id: number): void => {
    const def = defs.get(id);
    if (!def || replaced.has(id)) {
      return;
    }
    replaced.add(id);
    for (const a of def.args) {
      if (a.k === "v") {
        collect(a.id);
      }
    }
  };
  [next, ...roots].forEach(collect);
  return { next, orbit, roots, replaced, evaluate };
};

const restart = (func: Func, target: number, index: number, value: number): void => {
  for (const block of func.blocks.values()) {
    for (const edge of termEdges(block.term)) {
      if (edge.block === target && edge.args[index]?.k === "c") {
        edge.args[index] = konst(value);
      }
    }
  }
};

const JOINT_OPS = ["sub", "div", "sgt", "slt", "sge", "sle"];
const MAX_JOINT_STATES = 5;
const MAX_JOINT_WIDTH = 4;

const jointCache = new Map<string, number[] | null>();

type Joint = { root: number; consumer: Def; other: Operand; values: number[]; reversed: boolean };

const jointConsumers = (func: Func, counter: Counter): Joint[] | undefined => {
  const blocks = [...func.blocks.values()];
  const sets = valueSets(func);
  const joints: Joint[] = [];
  for (const root of counter.roots) {
    const users = blocks.flatMap((block) => block.insts.filter((inst) => !(inst.k === "op" && counter.replaced.has(inst.dst))
      && instUses(inst).some((o) => o.k === "v" && o.id === root)));
    const [consumer] = users;
    const edges = blocks.some((block) => (block.term.k === "branch" && block.term.cond.k === "v" && block.term.cond.id === root)
      || termEdges(block.term).some((edge) => edge.args.some((o) => o.k === "v" && o.id === root)));
    if (users.length !== 1 || edges || consumer?.k !== "op" || consumer.args.length !== 2) {
      return undefined;
    }
    const reversed = consumer.args[1]?.k === "v" && consumer.args[1].id === root;
    const other = consumer.args[reversed ? 0 : 1];
    const set = other?.k === "v" ? sets.get(other.id) : undefined;
    const switched = blocks.every((block) => block.insts.every((inst) => !instUses(inst).some((o) => o.k === "v" && o.id === consumer.dst)
      || ((inst.k === "store" || inst.k === "storeBatch") && inst.prop.k === "c" && CLAMPED_PROPS.has(inst.prop.v) && inst.value.k === "v" && inst.value.id === consumer.dst))
      && !(block.term.k === "branch" && block.term.cond.k === "v" && block.term.cond.id === consumer.dst)
      && !termEdges(block.term).some((edge) => edge.args.some((o) => o.k === "v" && o.id === consumer.dst)));
    if (!other || other.k !== "v" || !set || set.size === 0 || set.size > 4 || !switched) {
      return undefined;
    }
    joints.push({ root, consumer, other, values: [...set], reversed });
  }
  return joints;
};

const packJointCounter = (func: Func, counter: Counter, joints: Joint[], target: number, index: number, param: number): boolean => {
  const { orbit, next, evaluate } = counter;
  const count = orbit.length;
  const apply = (op: string, a: number, b: number): number | undefined => {
    try {
      return pureOps[op]?.eval([a, b]);
    } catch {
      return undefined;
    }
  };
  const wanted = joints.map((joint) => orbit.map((state) => {
    const inner = evaluate(joint.root, state) ?? NaN;
    return joint.values.map((q) => storeBool(apply(joint.consumer.op, joint.reversed ? q : inner, joint.reversed ? inner : q) ?? NaN));
  }));
  const key = JSON.stringify([count, wanted, joints.map((joint) => joint.values)]);
  const known = jointCache.get(key);
  if (known === null) {
    return false;
  }
  for (let width = known ? MAX_JOINT_WIDTH : 2; width <= MAX_JOINT_WIDTH; ++width) {
    const positions: number[] = known ? [...known] : [];
    const search = (): boolean => {
      if (positions.length === count) {
        const step = packedTable(positions, positions.map((_, n) => positions[(n + 1) % count] ?? 0), false);
        if (!step || step.width > width) {
          return false;
        }
        const forms = joints.map((joint, j) => {
          for (const op of JOINT_OPS) {
            for (const first of [true, false]) {
              if (positions.every((position, n) => joint.values.every((q, k) =>
                storeBool(apply(op, first ? q : position, first ? position : q) ?? NaN) === wanted[j]?.[n]?.[k]))) {
                return { op, first };
              }
            }
          }
          return undefined;
        });
        if (forms.some((form) => !form)) {
          return false;
        }
        jointCache.set(key, [...positions]);
        for (const block of func.blocks.values()) {
          block.insts = block.insts.map((inst): Inst => {
            if (inst.k !== "op") {
              return inst;
            }
            if (inst.dst === next) {
              return { k: "op", op: "ext", dst: next, args: [konst(step.table), vref(param), konst(step.width)] };
            }
            const at = joints.findIndex((joint) => joint.consumer.dst === inst.dst);
            const form = forms[at];
            const other = joints[at]?.other;
            return form && other ? { k: "op", op: form.op, dst: inst.dst, args: form.first ? [other, vref(param)] : [vref(param), other] } : inst;
          });
        }
        restart(func, target, index, positions[0] ?? 0);
        return true;
      }
      for (let position = 0; position < 2 ** width; ++position) {
        if (!positions.includes(position)) {
          positions.push(position);
          if (search()) {
            return true;
          }
          positions.pop();
        }
      }
      return false;
    };
    if (search()) {
      return true;
    }
  }
  jointCache.set(key, null);
  return false;
};

const packCounter = (func: Func, defs: Map<number, Def>, target: number, index: number, param: number): boolean => {
  const counter = counterAt(func, defs, target, index, param, MAX_TABLE_STATES);
  if (!counter) {
    return false;
  }
  if (1 + counter.roots.size >= counter.replaced.size) {
    const joints = counter.orbit.length <= MAX_JOINT_STATES && counter.replaced.size > 1 ? jointConsumers(func, counter) : undefined;
    return !!joints?.length && packJointCounter(func, counter, joints, target, index, param);
  }
  const { next, orbit, roots, evaluate } = counter;
  let spacing = 1;
  while (((orbit.length - 1) * spacing).toString(2).length > spacing) {
    ++spacing;
  }
  const positions = orbit.map((_, n) => n * spacing);
  const tables = new Map<number, { table: number; width: number }>();
  for (const id of [next, ...roots]) {
    const values = id === next ? positions.map((_, n) => positions[(n + 1) % positions.length]) : orbit.map((v) => evaluate(id, v));
    const packed = values.every((v) => v !== undefined) ? packedTable(positions, values.map((v) => v ?? NaN), false) : undefined;
    if (!packed) {
      return false;
    }
    tables.set(id, packed);
  }
  for (const block of func.blocks.values()) {
    block.insts = block.insts.map((inst): Inst => {
      const packed = inst.k === "op" ? tables.get(inst.dst) : undefined;
      return inst.k === "op" && packed ? { k: "op", op: "ext", dst: inst.dst, args: [konst(packed.table), vref(param), konst(packed.width)] } : inst;
    });
  }
  restart(func, target, index, 0);
  return true;
};

const scaleCounter = (func: Func, defs: Map<number, Def>, target: number, index: number, param: number): boolean => {
  const counter = counterAt(func, defs, target, index, param, MAX_SCALED_STATES);
  if (!counter || counter.roots.size === 0) {
    return false;
  }
  const { next, orbit, roots, evaluate } = counter;
  const period = orbit.length;
  const switched = (inst: Inst): boolean => (inst.k === "store" || inst.k === "storeBatch") && inst.prop.k === "c" && CLAMPED_PROPS.has(inst.prop.v)
    && inst.value.k === "v" && roots.has(inst.value.id);
  const blocks = [...func.blocks.values()];
  const elsewhere = blocks.some((block) => block.insts.some((inst) => !switched(inst) && !(inst.k === "op" && counter.replaced.has(inst.dst))
    && instUses(inst).some((o) => o.k === "v" && roots.has(o.id)))
    || [block.term].some((term) => (term.k === "branch" && term.cond.k === "v" && roots.has(term.cond.id))
      || termEdges(term).some((edge) => edge.args.some((o) => o.k === "v" && roots.has(o.id)))));
  const [first] = roots;
  const lit = orbit.map((v) => storeBool(evaluate(first ?? -1, v) ?? NaN) === 1);
  if (elsewhere || first === undefined
    || [...roots].some((id) => orbit.some((v, n) => (storeBool(evaluate(id, v) ?? NaN) === 1) !== lit[n]))) {
    return false;
  }
  const on = lit.filter(Boolean).length;
  const begin = lit.findIndex((value, n) => value && !lit[(n + period - 1) % period]);
  if (on === 0 || on === period || begin < 0 || lit.some((value, n) => value !== ((n - begin + period) % period < on))) {
    return false;
  }
  const off = period - on;
  const phase = (off - begin + period) % period;
  for (let bits = 1; bits <= 40; ++bits) {
    const step = Math.ceil((2 ** bits) / off) / 2 ** bits;
    const wrap = step * period;
    let value = phase * step;
    const initial = value;
    let exact = step * (off - 1) < SWITCH_ON && step * off >= SWITCH_ON;
    for (let n = 0; exact && n < period; ++n) {
      exact = storeBool(value) === Number(lit[n]) && (storeBool(value) === 1) === (value >= SWITCH_ON);
      value = pureOps.mod?.eval([value + step, wrap]) ?? NaN;
    }
    if (!exact || !Object.is(value, initial)) {
      continue;
    }
    const sum = func.newVar();
    for (const block of blocks) {
      block.insts = block.insts.flatMap((inst): Inst[] => {
        if (inst.k === "op" && inst.dst === next) {
          return [{ k: "op", op: "add", dst: sum, args: [vref(param), konst(step)] }, { k: "op", op: "mod", dst: next, args: [vref(sum), konst(wrap)] }];
        }
        return switched(inst) && (inst.k === "store" || inst.k === "storeBatch") ? [{ ...inst, value: vref(param) }] : [inst];
      });
    }
    restart(func, target, index, initial);
    return true;
  }
  return false;
};

const eachCounter = (func: Func, apply: (defs: Map<number, Def>, target: number, index: number, param: number) => boolean): boolean => {
  const defs = new Map<number, Def>();
  for (const block of func.blocks.values()) {
    for (const inst of block.insts) {
      if (inst.k === "op") {
        defs.set(inst.dst, inst);
      }
    }
  }
  for (const block of func.blocks.values()) {
    for (const [index, param] of block.params.entries()) {
      if (apply(defs, block.id, index, param)) {
        return true;
      }
    }
  }
  return false;
};

export const packCyclicCounters = (func: Func): boolean => eachCounter(func, (...args) => packCounter(func, ...args));

export const scaleThresholdCounters = (func: Func): boolean => eachCounter(func, (...args) => scaleCounter(func, ...args));
