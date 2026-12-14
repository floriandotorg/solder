import { pureOps } from "../ic10/semantics";
import { konst, vref, type Inst, type Operand } from "../ir/ir";
import { comparisonBound } from "../opt/fold";
import { BINARY, TERNARY, UNARY } from "../opt/superopt";

type Op = Extract<Inst, { k: "op" }>;

type Test = { inst: Op; x: number; limit: number; below: boolean; strict: boolean };

type Tree = { value: number } | { test: Test; select?: Op; then: Tree; else: Tree };

type Cut = { limit: number; inclusive: boolean };

type Arg = { source: number } | { constant: number } | { step: number };

type Step = { op: string; args: Arg[] };

export const adjacent = (value: number, increase: boolean): number => {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  view.setBigUint64(0, view.getBigUint64(0) + ((value > 0) === increase ? 1n : -1n));
  return view.getFloat64(0);
};

export const thresholdTest = (inst: Inst | undefined): Test | undefined => {
  if (inst?.k !== "op") {
    return undefined;
  }
  const bound = comparisonBound(inst);
  if (bound?.value.k !== "v" || !Number.isFinite(bound.limit) || Math.abs(bound.limit) > 1e12
    || (bound.limit !== 0 && Math.abs(bound.limit) < 1e-12)) {
    return undefined;
  }
  return { inst, x: bound.value.id, limit: bound.limit, below: bound.upper, strict: bound.strict };
};

const evaluate = (op: string, args: number[]): number | undefined => {
  try {
    const value = pureOps[op]?.eval(args);
    return value !== undefined && Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
};

const combinerCache = new Map<string, Step[] | null>();

const operandSets = (count: number, pool: Arg[], required?: Arg): Arg[][] => {
  let result: Arg[][] = [[]];
  for (let n = 0; n < count; ++n) {
    result = result.flatMap((prefix) => pool.map((arg) => [...prefix, arg]));
  }
  return result.filter((args) => (required ? args.includes(required) : args.some((a) => !("constant" in a))));
};

const OPERATIONS: [string, number][] = [...UNARY.map((op): [string, number] => [op, 1]), ...BINARY.map((op): [string, number] => [op, 2]), ["select", 3], ...TERNARY.map((op): [string, number] => [op, 3])];

const searchCombiner = (sources: number[][], target: number[]): Step[] | undefined => {
  const key = `${sources.map((s) => s.join(",")).join(";")}|${target.map((t) => (Object.is(t, -0) ? "-0" : t)).join(",")}`;
  const cached = combinerCache.get(key);
  if (cached !== undefined) {
    return cached ?? undefined;
  }
  const found = searchCombinerUncached(sources, target);
  if (combinerCache.size > 5000) {
    combinerCache.clear();
  }
  combinerCache.set(key, found ?? null);
  return found;
};

const searchCombinerUncached = (sources: number[][], target: number[]): Step[] | undefined => {
  const rows = target.map((_, n) => n);
  const hits = (values: (row: number) => number | undefined): boolean => rows.every((row) => Object.is(values(row), target[row]));
  const direct = sources.findIndex((s) => hits((row) => s[row]));
  if (direct >= 0) {
    return [];
  }
  const constants = [...new Set([...target, 0, 1, -1, 2])].slice(0, 8);
  const pool: Arg[] = [...sources.map((_, source): Arg => ({ source })), ...constants.map((constant): Arg => ({ constant }))];
  const read = (arg: Arg, row: number, middle?: number[]): number =>
    "source" in arg ? (sources[arg.source]?.[row] ?? NaN) : "constant" in arg ? arg.constant : (middle?.[row] ?? NaN);
  const first: { step: Step; values: number[] }[] = [];
  const seen = new Set<string>(sources.map((s) => s.join(",")));
  for (const [op, arity] of OPERATIONS) {
    for (const args of operandSets(arity, pool)) {
      const values: number[] = [];
      for (const row of rows) {
        const value = evaluate(op, args.map((a) => read(a, row)));
        if (value === undefined) {
          break;
        }
        values.push(value);
      }
      if (values.length !== rows.length) {
        continue;
      }
      if (hits((row) => values[row])) {
        return [{ op, args }];
      }
      const signature = values.map((v) => (Object.is(v, -0) ? "-0" : v)).join(",");
      if (!seen.has(signature)) {
        seen.add(signature);
        first.push({ step: { op, args }, values });
      }
    }
  }
  const middle: Arg = { step: 0 };
  const extended = [...pool, middle];
  const second = OPERATIONS.flatMap(([op, arity]) => operandSets(arity, extended, middle).map((args): Step => ({ op, args })));
  for (const candidate of first) {
    for (const step of second) {
      if (hits((row) => evaluate(step.op, step.args.map((a) => read(a, row, candidate.values))))) {
        return [candidate.step, step];
      }
    }
  }
  return undefined;
};

const leaves = (tree: Tree): number[] => ("value" in tree ? [tree.value] : [...leaves(tree.then), ...leaves(tree.else)]);

const COMBINING = new Set(["select", "or", "and"]);

const buildTree = (o: Operand | undefined, defs: Map<number, Op>, uses: Map<number, number>, root: boolean): Tree | undefined => {
  if (!o) {
    return undefined;
  }
  if (o.k === "c") {
    return Number.isFinite(o.v) ? { value: o.v } : undefined;
  }
  const def = defs.get(o.id);
  if (!def || (!root && uses.get(def.dst) !== 1)) {
    return undefined;
  }
  if (def.op === "or" || def.op === "and") {
    const [left, right] = def.args;
    for (const [flag, rest] of [[left, right], [right, left]]) {
      const test = flag?.k === "v" ? thresholdTest(defs.get(flag.id)) : undefined;
      const tail = test ? buildTree(rest, defs, uses, false) : undefined;
      if (test && tail && leaves(tail).every((v) => v === 0 || v === 1)) {
        return def.op === "or" ? { test, select: def, then: { value: 1 }, else: tail } : { test, select: def, then: tail, else: { value: 0 } };
      }
    }
    return undefined;
  }
  if (def.op !== "select") {
    const test = thresholdTest(def);
    return test ? { test, then: { value: 1 }, else: { value: 0 } } : undefined;
  }
  const [cond, yes, no] = def.args;
  const test = cond?.k === "v" ? thresholdTest(defs.get(cond.id)) : undefined;
  const then = buildTree(yes, defs, uses, false);
  const otherwise = buildTree(no, defs, uses, false);
  return test && then && otherwise ? { test, select: def, then, else: otherwise } : undefined;
};

const nodes = (tree: Tree): Extract<Tree, { test: Test }>[] => ("value" in tree ? [] : [tree, ...nodes(tree.then), ...nodes(tree.else)]);

const valueAt = (tree: Tree, holds: (test: Test) => boolean): number => ("value" in tree ? tree.value : valueAt(holds(tree.test) ? tree.then : tree.else, holds));

type Shape = { cuts: Cut[]; values: number[]; unordered: number };

const shapeOf = (tree: Tree): Shape => {
  const limits = [...new Set(nodes(tree).map((n) => n.test.limit))].sort((a, b) => a - b);
  const at = (position: number): number => valueAt(tree, (test) => {
    const own = 2 * limits.indexOf(test.limit) + 1;
    return position === own ? !test.strict : (position < own) === test.below;
  });
  const values = [at(0)];
  const cuts: Cut[] = [];
  for (let position = 1; position <= 2 * limits.length; ++position) {
    const value = at(position);
    if (!Object.is(value, values[values.length - 1])) {
      cuts.push({ limit: limits[(position - 1) >> 1] ?? NaN, inclusive: position % 2 === 0 });
      values.push(value);
    }
  }
  return { cuts, values, unordered: valueAt(tree, () => false) };
};

type Probe = { op: string; limit: number };

const unify = (first: Probe, second: Probe, below: boolean): { op: string; limits: [number, number] } | undefined => {
  if (first.op === second.op) {
    return { op: first.op, limits: [first.limit, second.limit] };
  }
  const strict = below ? "slt" : "sgt";
  const loose = below ? "sle" : "sge";
  for (const op of [strict, loose]) {
    const convert = (probe: Probe): number | undefined => {
      if (probe.op === op) {
        return probe.limit;
      }
      return probe.limit === 0 ? undefined : adjacent(probe.limit, (op === strict) === below);
    };
    const a = convert(first);
    const b = convert(second);
    if (a !== undefined && b !== undefined && Number.isFinite(a) && Number.isFinite(b)) {
      return { op, limits: [a, b] };
    }
  }
  return undefined;
};

const rebuild = (shape: Shape, x: number, dst: number, fresh: () => number, budget: number): Op[] | undefined => {
  const top = shape.values[shape.values.length - 1];
  const below = Object.is(shape.unordered, top);
  if (!below && !Object.is(shape.unordered, shape.values[0])) {
    return undefined;
  }
  const regions = below ? shape.values : [...shape.values].reverse();
  const probes = (below ? shape.cuts : [...shape.cuts].reverse()).map((cut): Probe => ({
    op: below ? (cut.inclusive ? "sle" : "slt") : (cut.inclusive ? "sgt" : "sge"),
    limit: cut.limit,
  }));
  const [first, second, third] = probes;
  const result: Op[] = [];
  const emit = (op: string, args: Operand[]): Operand => {
    const inst: Op = { k: "op", op, dst: fresh(), args };
    result.push(inst);
    return vref(inst.dst);
  };
  const probe = (p: Probe): Operand => emit(p.op, [vref(x), konst(p.limit)]);
  let sources: { operand: Operand; values: number[] }[];
  if (first && !second) {
    sources = [{ operand: probe(first), values: [1, 0] }];
  } else if (first && second && !third) {
    sources = [{ operand: probe(first), values: [1, 0, 0] }, { operand: probe(second), values: [1, 1, 0] }];
  } else if (first && second && third && probes.length === 3) {
    const outer = unify(first, third, below);
    if (!outer) {
      return undefined;
    }
    const half = probe(second);
    const threshold = emit("select", [half, konst(outer.limits[0]), konst(outer.limits[1])]);
    sources = [{ operand: half, values: [1, 1, 0, 0] }, { operand: emit(outer.op, [vref(x), threshold]), values: [1, 0, 1, 0] }];
  } else {
    return undefined;
  }
  if (result.length >= budget) {
    return undefined;
  }
  const steps = searchCombiner(sources.map((s) => s.values), regions);
  if (!steps || result.length + steps.length >= budget) {
    return undefined;
  }
  const made: Operand[] = [];
  for (const step of steps) {
    made.push(emit(step.op, step.args.map((a) => ("source" in a ? (sources[a.source]?.operand ?? konst(NaN)) : "constant" in a ? konst(a.constant) : (made[a.step] ?? konst(NaN))))));
  }
  const last = steps.length ? result[result.length - 1] : result.find((i) => sources.some((s) => s.operand.k === "v" && s.operand.id === i.dst && s.values.every((v, n) => Object.is(v, regions[n]))));
  if (!last) {
    return undefined;
  }
  const renamed = last.dst;
  last.dst = dst;
  return result.map((inst) => ({ ...inst, args: inst.args.map((a) => (a.k === "v" && a.id === renamed ? vref(dst) : a)) }));
};

const FIELD_BITS = 53;
const MAX_FIELD_WIDTH = 8;

type Projection = { offset: number; scale: number; marks: number[] };

type Ramp = { from: number; to: number; marks: number[]; cells: number };

const above = (value: number): number => (value === 0 ? Number.MIN_VALUE : adjacent(value, true));

const below = (value: number): number => (value === 0 ? -Number.MIN_VALUE : adjacent(value, false));

const nudged = (value: number, reach = 1): number[] => {
  const result = [value];
  let up = value;
  let down = value;
  for (let n = 0; n < reach && value !== 0; ++n) {
    up = above(up);
    down = below(down);
    result.push(up, down);
  }
  return result.filter((v) => Number.isFinite(v));
};

const project = (x: number, offset: number, scale: number): number => {
  const shifted = offset === 0 ? x : x - offset;
  return scale === 1 ? shifted : shifted * scale;
};

const landsOn = (bounds: number[], marks: number[], offset: number, scale: number, first: number, last: number): boolean =>
  scale > 0 && bounds.every((bound, n) => {
    const mark = marks[n] ?? NaN;
    return Number.isInteger(mark) && mark >= first && mark <= last && mark > (marks[n - 1] ?? -Infinity)
      && project(below(bound), offset, scale) < mark && project(bound, offset, scale) >= mark;
  });

const scaledGrid = (bounds: number[], first: number, last: number): Projection | undefined => {
  const [lowest] = bounds;
  if (lowest === undefined || lowest <= 0) {
    return undefined;
  }
  for (let mark = first; mark <= last; ++mark) {
    for (const scale of mark === lowest ? [1] : nudged(mark / lowest)) {
      const marks = bounds.map((bound) => Math.round(bound * scale));
      if (landsOn(bounds, marks, 0, scale, first, last)) {
        return { offset: 0, scale, marks };
      }
    }
  }
  return undefined;
};

const shiftedGrid = (bounds: number[], first: number, last: number): Projection | undefined => {
  const [lowest, second] = bounds;
  if (lowest === undefined || second === undefined) {
    return undefined;
  }
  for (let parts = 1; first + parts <= last; ++parts) {
    const step = (second - lowest) / parts;
    for (const scale of step === 1 ? [1] : nudged(1 / step)) {
      const marks = bounds.map((bound) => first + Math.round((bound - lowest) * scale));
      for (const offset of nudged(lowest - first / scale)) {
        if (offset !== 0 && landsOn(bounds, marks, offset, scale, first, last)) {
          return { offset, scale, marks };
        }
      }
    }
  }
  return undefined;
};

const interpolate = (from: number, to: number, t: number): number => pureOps.lerp?.eval([from, to, t]) ?? NaN;

const RAMP_REACH = 6;
const RAMP_LEADS = 3;
const rampCache = new Map<string, Ramp | null>();

const rampOn = (bounds: number[], from: number, to: number, base: number, last: number): Ramp | undefined => {
  const marks = bounds.map((bound) => Math.floor(interpolate(from, to, bound)));
  const cells = Math.floor(interpolate(from, to, 1));
  const lands = Math.floor(from) >= base && cells <= last && bounds.every((bound, n) => {
    const mark = marks[n] ?? NaN;
    return mark > (marks[n - 1] ?? Math.floor(from)) && interpolate(from, to, below(bound)) < mark && interpolate(from, to, bound) >= mark;
  });
  return lands ? { from, to, marks, cells } : undefined;
};

const searchRamp = (bounds: number[], base: number, last: number): Ramp | undefined => {
  const [lowest, second] = bounds;
  const highest = bounds[bounds.length - 1];
  if (lowest === undefined || second === undefined || highest === undefined || lowest <= 0 || highest > 1) {
    return undefined;
  }
  for (let parts = 1; base + parts <= last; ++parts) {
    const rate = parts / (second - lowest);
    const lead = lowest * rate;
    for (let extra = 0; extra < RAMP_LEADS; ++extra) {
      const start = base + extra + Math.ceil(lead) - lead;
      for (const from of nudged(start, RAMP_REACH)) {
        for (const to of nudged(start + rate, RAMP_REACH)) {
          const ramp = rampOn(bounds, from, to, base, last);
          if (ramp) {
            return ramp;
          }
        }
      }
    }
  }
  return undefined;
};

const rampFor = (bounds: number[], base: number, last: number): Ramp | undefined => {
  const key = `${bounds.join(",")}|${base}|${last}`;
  const cached = rampCache.get(key);
  if (cached !== undefined) {
    return cached ?? undefined;
  }
  const found = searchRamp(bounds, base, last);
  if (rampCache.size > 2000) {
    rampCache.clear();
  }
  rampCache.set(key, found ?? null);
  return found;
};

const tabulate = (shape: Shape, x: number, dst: number, fresh: () => number, nanFree: boolean): Op[] | undefined => {
  const separate = !nanFree && !Object.is(shape.unordered, shape.values[0]);
  const stored = separate ? [...shape.values, shape.unordered] : shape.values;
  if (shape.cuts.length === 0 || stored.some((v) => !Number.isInteger(v) || v < 0 || Object.is(v, -0) || v >= 2 ** MAX_FIELD_WIDTH)) {
    return undefined;
  }
  const width = Math.max(1, ...stored.map((v) => Math.floor(Math.log2(Math.max(v, 1))) + 1));
  const shift = Math.ceil(Math.log2(width));
  const last = Math.floor((FIELD_BITS - width) / 2 ** shift);
  const first = separate ? 2 : 1;
  const bounds = shape.cuts.map((cut) => (cut.inclusive ? above(cut.limit) : cut.limit));
  const ramp = rampFor(bounds, first - 1, last);
  const grid = ramp ? undefined : (scaledGrid(bounds, first, last) ?? shiftedGrid(bounds, first, last));
  const marks = ramp?.marks ?? grid?.marks;
  if (!marks) {
    return undefined;
  }
  const top = marks[marks.length - 1] ?? first;
  const result: Op[] = [];
  const emit = (op: string, args: Operand[]): Operand => {
    const inst: Op = { k: "op", op, dst: fresh(), args };
    result.push(inst);
    return vref(inst.dst);
  };
  let position: Operand = vref(x);
  if (ramp) {
    position = emit("lerp", [konst(ramp.from), konst(ramp.to), position]);
  } else if (grid) {
    position = grid.offset === 0 ? position : emit("sub", [position, konst(grid.offset)]);
    position = grid.scale === 1 ? position : emit("mul", [position, konst(grid.scale)]);
    position = emit("clamp", [position, konst(first - 1), konst(top)]);
  }
  if (shift > 0 || !nanFree) {
    position = emit("sll", [position, konst(shift)]);
  }
  let packed = 0n;
  for (let cell = 0; cell <= (ramp?.cells ?? top); ++cell) {
    const value = separate && cell === 0 ? shape.unordered : (shape.values[marks.filter((mark) => mark <= cell).length] ?? 0);
    packed |= BigInt(value) << BigInt(cell * 2 ** shift);
  }
  result.push({ k: "op", op: "ext", dst, args: [konst(Number(packed)), position, konst(width)] });
  return result;
};

export type Lookup = { nanFree: Set<number>; used: boolean };

export const bisectLadders = (instructions: Inst[], uses: Map<number, number>, fresh: () => number, lookup?: Lookup): Inst[] => {
  if (!instructions.some((i) => i.k === "op" && COMBINING.has(i.op))) {
    return instructions;
  }
  const defs = new Map<number, Op>();
  for (const inst of instructions) {
    if (inst.k === "op") {
      defs.set(inst.dst, inst);
    }
  }
  const removed = new Set<Inst>();
  const replacements = new Map<Inst, Op[]>();
  for (let n = instructions.length - 1; n >= 0; --n) {
    const root = instructions[n];
    if (root?.k !== "op" || !COMBINING.has(root.op) || removed.has(root)) {
      continue;
    }
    const tree = buildTree(vref(root.dst), defs, uses, true);
    const inner = tree ? nodes(tree) : [];
    const [x] = inner.map((node) => node.test.x);
    if (!tree || x === undefined || inner.some((node) => node.test.x !== x)) {
      continue;
    }
    const tests = [...new Set(inner.map((node) => node.test.inst))];
    const dropped = tests.filter((test) => test.dst === root.dst || inner.filter((node) => node.test.inst === test).length === uses.get(test.dst));
    const selects = inner.flatMap((node) => (node.select ? [node.select] : []));
    const budget = selects.length + dropped.length;
    const shape = shapeOf(tree);
    const bisected = rebuild(shape, x, root.dst, fresh, budget);
    const table = lookup ? tabulate(shape, x, root.dst, fresh, lookup.nanFree.has(x)) : undefined;
    const tabled = table !== undefined && table.length < Math.min(budget, bisected?.length ?? Infinity);
    const rebuilt = tabled ? table : bisected;
    if (!rebuilt) {
      continue;
    }
    if (lookup && tabled) {
      lookup.used = true;
    }
    for (const inst of [...selects, ...dropped]) {
      removed.add(inst);
    }
    replacements.set(root, rebuilt);
  }
  if (replacements.size === 0) {
    return instructions;
  }
  return instructions.flatMap((inst) => replacements.get(inst) ?? (removed.has(inst) ? [] : [inst]));
};
