import { pureOps } from "../ic10/semantics";
import { experimental } from "../level";
import type { LInst, Target } from "./emit";
import { deadFrom, mentions } from "./loops";
import { INVERSE, num, reg, type MOperand } from "./mir";

const STACK_POINTER = 16;
const FIXED_DEVICE = /^d(\d+|b)$/;
const PIN_READS = new Set(["l", "ls", "lr"]);
const READS = new Set([...PIN_READS, "lb", "lbn", "lbs", "lbns", "ld"]);
const PIN_WRITES = new Set(["s", "ss"]);
const WRITES = new Set([...PIN_WRITES, "sb", "sbn", "sbs", "sd"]);
const ANYWHERE = "*";
const STACK = "stack";

type Effect = { place: string; write: boolean };

type Step = { inst: LInst; reads: number[]; writes: number[]; effect?: Effect; pure: boolean };

type Span = { lo: number; hi: number };

const registers = (ops: MOperand[]): number[] => ops.flatMap((o) => (o.k === "r" ? [o.id] : o.k === "x" ? [o.id, ...o.table] : []));

const stepOf = (inst: LInst): Step | undefined => {
  if (inst.target || inst.ops.some((o) => o.k === "d" && !FIXED_DEVICE.test(o.text))) {
    return undefined;
  }
  const [first, ...rest] = inst.ops;
  const device = inst.ops.find((o) => o.k === "d");
  const pin = device?.k === "d" ? device.text : ANYWHERE;
  const memory = pin === "db" ? STACK : ANYWHERE;
  const store = (place: string): Effect => ({ place, write: true });
  const load = (place: string): Effect => ({ place, write: false });
  if (inst.op === "push") {
    return { inst, reads: [...registers(inst.ops), STACK_POINTER], writes: [STACK_POINTER], effect: store(STACK), pure: false };
  }
  if (inst.op === "put") {
    return { inst, reads: registers(inst.ops), writes: [], effect: store(memory), pure: false };
  }
  if (WRITES.has(inst.op)) {
    return { inst, reads: registers(inst.ops), writes: [], effect: store(PIN_WRITES.has(inst.op) ? pin : ANYWHERE), pure: false };
  }
  if (first?.k !== "r" || first.id >= STACK_POINTER) {
    return undefined;
  }
  if (inst.op === "pop" || inst.op === "peek") {
    return { inst, reads: [STACK_POINTER], writes: [first.id, ...(inst.op === "pop" ? [STACK_POINTER] : [])], effect: load(STACK), pure: false };
  }
  if (inst.op === "get") {
    return { inst, reads: registers(rest), writes: [first.id], effect: load(memory), pure: false };
  }
  if (READS.has(inst.op)) {
    return { inst, reads: registers(rest), writes: [first.id], effect: load(PIN_READS.has(inst.op) ? pin : ANYWHERE), pure: false };
  }
  const semantics = pureOps[inst.op];
  return semantics && semantics.arity === rest.length
    ? { inst, reads: registers(rest), writes: [first.id], pure: rest.every((o) => o.k === "r" || (o.k === "n" && o.text === undefined)) }
    : undefined;
};

const independent = (a: Step, b: Step): boolean =>
  !a.effect || !b.effect || (!a.effect.write && !b.effect.write)
  || (a.effect.place !== ANYWHERE && b.effect.place !== ANYWHERE && a.effect.place !== b.effect.place);

const external = (step: Step): boolean => !!step.effect && step.effect.place !== STACK;

const swappable = (a: Step, b: Step): boolean => independent(a, b) && (experimental() || !external(a) || !external(b));

const disjoint = (a: Step, b: Step): boolean =>
  !a.writes.some((r) => b.reads.includes(r) || b.writes.includes(r)) && !b.writes.some((r) => a.reads.includes(r));

const touchesPointer = (step: Step): boolean => step.reads.includes(STACK_POINTER) || step.writes.includes(STACK_POINTER);

const alike = (kept: Step, tail: Step): boolean =>
  kept.inst.op === tail.inst.op && kept.inst.ops.length === tail.inst.ops.length && !touchesPointer(kept) && !touchesPointer(tail)
  && kept.inst.ops.every((o, position) => {
    const mine = tail.inst.ops[position];
    return o.k === "r" ? mine?.k === "r" || (mine?.k === "x" && position > 0)
      : o.k === "n" ? mine?.k === "n" && Object.is(o.v, mine.v) && o.text === mine.text
        : o.k === "d" && mine?.k === "d" && o.text === mine.text;
  });

const MAX_ALIGNMENTS = 96;

const alignments = (tail: Step[], steps: Step[]): Map<number, number>[] => {
  const found: Map<number, number>[] = [];
  const extend = (position: number, least: number, pairs: [number, number][]): void => {
    if (found.length >= MAX_ALIGNMENTS) {
      return;
    }
    const step = tail[position];
    if (!step) {
      found.push(new Map(pairs));
      return;
    }
    for (let n = least; n < steps.length; ++n) {
      const candidate = steps[n];
      if (candidate && alike(candidate, step)) {
        extend(position + 1, n + 1, [...pairs, [n, position]]);
      }
    }
    if (position > 0) {
      extend(position + 1, least, pairs);
    }
  };
  extend(0, 0, []);
  return found.sort((a, b) => b.size - a.size);
};

const MONOTONE = new Set(["move", "add", "sub", "min", "max", "slt", "sgt", "sle", "sge", "sltz", "sgtz", "slez", "sgez"]);

const spanOf = (op: string, inputs: (Span | undefined)[]): Span | undefined => {
  const semantics = pureOps[op];
  if (!semantics || !MONOTONE.has(op) || inputs.length !== semantics.arity || !allDefined(inputs)) {
    return undefined;
  }
  const corners = inputs.reduce<number[][]>((partial, span) => partial.flatMap((chosen) => [[...chosen, span.lo], [...chosen, span.hi]]), [[]]).map(semantics.eval);
  return corners.some(Number.isNaN) ? undefined : { lo: Math.min(...corners), hi: Math.max(...corners) };
};

const exactly = (o: MOperand): Span | undefined => (o.k === "n" && o.text === undefined && !Number.isNaN(o.v) ? { lo: o.v, hi: o.v } : undefined);

type Test = { cond: string; bound: number };

const pointerTest = (inst: LInst | undefined): Test | undefined => {
  const name = inst?.op.slice(1) ?? "";
  const zero = name.endsWith("z");
  const cond = zero ? name.slice(0, -1) : name;
  const [subject, limit] = inst?.ops ?? [];
  const bound = zero ? 0 : limit?.k === "n" && limit.text === undefined ? limit.v : NaN;
  return inst?.target && subject?.k === "r" && subject.id === STACK_POINTER && inst.ops.length === (zero ? 1 : 2)
    && ["lt", "le", "gt", "ge"].includes(cond) && !Number.isNaN(bound) ? { cond, bound } : undefined;
};

const entersSecond = (left: Test, stays: Test): boolean => {
  const rising = left.cond === "lt" || left.cond === "le";
  const gap = rising ? left.bound - stays.bound : stays.bound - left.bound;
  const open = left.cond === "le" || left.cond === "ge";
  const strict = stays.cond === "gt" || stays.cond === "lt";
  return (rising ? ["gt", "ge"] : ["lt", "le"]).includes(stays.cond) && (gap > 0 || (gap === 0 && (open || !strict)));
};

const SMALL = 2 ** 31;

const wholeStep = (o: MOperand | undefined): boolean => o?.k === "n" && o.text === undefined && Number.isInteger(o.v) && Math.abs(o.v) <= SMALL;

const isPointer = (o: MOperand | undefined): boolean => o?.k === "r" && o.id === STACK_POINTER;

const wholePointer = (code: LInst[]): boolean => code.every((inst) => {
  const [dest, left, right] = inst.ops;
  if (!mentions(dest, STACK_POINTER) || inst.target || inst.op === "push") {
    return true;
  }
  return dest?.k === "r" && ((inst.op === "move" && wholeStep(left))
    || (inst.op === "add" && ((isPointer(left) && wholeStep(right)) || (isPointer(right) && wholeStep(left))))
    || (inst.op === "sub" && isPointer(left) && wholeStep(right)));
});

type Mirror = { register: number; offset: number; copied: boolean };

const pointerMirrors = (body: LInst[]): Mirror[] => body.flatMap((inst, at): Mirror[] => {
  const [dest, left, right] = inst.ops;
  const amount = isPointer(left) ? right : isPointer(right) ? left : undefined;
  const after = body.slice(at + 1);
  return inst.op === "add" && dest?.k === "r" && dest.id < STACK_POINTER && amount?.k === "n" && wholeStep(amount)
    && !after.some((other) => other.op === "pop" || (other.op !== "push" && mentions(other.ops[0], STACK_POINTER)))
    && !body.some((other, n) => n !== at && mentions(other.ops[0], dest.id))
    ? [{ register: dest.id, offset: amount.v - after.filter((other) => other.op === "push").length, copied: false }] : [];
}).sort((a, b) => Math.abs(a.offset) - Math.abs(b.offset));

const allDefined = <T>(items: (T | undefined)[]): items is T[] => items.every((item) => item !== undefined);

const heldSpan = (test: Test): Span => ({
  lo: test.cond === "gt" ? Math.floor(test.bound) + 1 : test.cond === "ge" ? Math.ceil(test.bound) : -Infinity,
  hi: test.cond === "lt" ? Math.ceil(test.bound) - 1 : test.cond === "le" ? Math.floor(test.bound) : Infinity,
});

type Flow = Map<number, number | undefined>;

const flows = (steps: Step[], members: number[]): Map<number, Flow> => {
  const latest = new Map<number, number>();
  return new Map(members.map((n) => {
    const step = steps[n];
    const sources: Flow = new Map((step?.reads ?? []).filter((r) => r !== STACK_POINTER).map((r) => [r, latest.get(r)]));
    step?.writes.filter((r) => r !== STACK_POINTER).forEach((r) => latest.set(r, n));
    return [n, sources];
  }));
};

const valueSpans = (steps: Step[], reaching: Map<number, Flow>, pointer: Span): Map<number, Span> => {
  const spans = new Map<number, Span>();
  let top = pointer;
  steps.forEach((step, n) => {
    const span = step.pure
      ? spanOf(step.inst.op, step.inst.ops.slice(1).map((o) => (o.k !== "r" ? exactly(o) : o.id === STACK_POINTER ? top : spans.get(reaching.get(n)?.get(o.id) ?? -1))))
      : undefined;
    if (span) {
      spans.set(n, span);
    }
    const shift = step.inst.op === "push" ? 1 : step.inst.op === "pop" ? -1 : 0;
    top = { lo: top.lo + shift, hi: top.hi + shift };
  });
  return spans;
};

const defines = (step: Step): boolean => step.writes.some((r) => r !== STACK_POINTER);

type Shape = {
  code: LInst[]; top: number; first: LInst[]; back: number; again: number; exit: Target; exitLine: number; dropped: number; fresh: number;
  steps: Step[]; left: Test; stays: Test;
};

type Forced = Map<number, number>;

type Lookup = { step: number; position: number; register: number; index: number; table: number[] };

const MAX_PINNED = 2;

const sharedTail = (shape: Shape, from: number, tail: Step[], kept: Map<number, number>, mirror: Mirror): LInst[] | undefined => {
  const { code, first, steps } = shape;
  const matched = new Set(kept.values());
  const everything = flows(tail, tail.map((_, position) => position));
  const feeding = new Set<number>();
  const trace = (position: number, register: number): void => {
    const source = everything.get(position)?.get(register);
    const step = source === undefined ? undefined : tail[source];
    if (source === undefined || !step?.pure || matched.has(source) || feeding.has(source)) {
      return;
    }
    feeding.add(source);
    step.reads.forEach((r) => trace(source, r));
  };
  matched.forEach((position) => tail[position]?.inst.ops.forEach((o) => {
    if (o.k === "x") {
      trace(position, o.id);
    }
  }));
  const staying: number[] = [];
  const hoisted: number[] = [];
  for (const [position, step] of tail.entries()) {
    const movable = !feeding.has(position) && staying.every((earlier) => {
      const other = tail[earlier];
      return !!other && disjoint(step, other) && swappable(step, other);
    });
    if (matched.has(position) || (!movable && step.pure)) {
      staying.push(position);
    } else if (movable) {
      hoisted.push(position);
    } else {
      return undefined;
    }
  }
  const origin = flows(tail, staying);
  const reaching = flows(steps, steps.map((_, n) => n));
  const rest = steps.map((_, n) => n).filter((n) => !kept.has(n));
  const incoming = new Set([...reaching.values()].flatMap((sources) => [...sources].filter(([, def]) => def === undefined).map(([r]) => r)));
  const written = new Set(steps.flatMap((step) => step.writes.filter((r) => r !== STACK_POINTER)));
  const overtakes = (n: number): boolean => [...kept.keys()].some((earlier) => {
    const moved = steps[n];
    const other = steps[earlier];
    return earlier < n && !(moved && other && swappable(moved, other));
  });
  if ([...incoming].some((r) => written.has(r))
    || rest.some((n) => overtakes(n) || [...(reaching.get(n)?.values() ?? [])].some((def) => def !== undefined && kept.has(def)))) {
    return undefined;
  }
  const bind = (forced: Forced, n: number, register: number, target: number): Forced | undefined => {
    const position = kept.get(n) ?? -1;
    const def = reaching.get(n)?.get(register);
    const source = origin.get(position)?.get(target);
    if (def !== undefined && kept.has(def)) {
      return source === kept.get(def) ? forced : undefined;
    }
    const occupied = [...forced.values()].includes(target);
    if (source !== undefined || target >= STACK_POINTER) {
      return undefined;
    }
    if (def === undefined) {
      return target === register && !occupied ? forced : undefined;
    }
    if (forced.has(def)) {
      return forced.get(def) === target ? forced : undefined;
    }
    return occupied || incoming.has(target) ? undefined : new Map(forced).set(def, target);
  };
  const lookups: Lookup[] = [];
  let direct: Forced | undefined = new Map();
  for (const [n, position] of kept) {
    const step = steps[n];
    const other = tail[position];
    if (!step || !other) {
      return undefined;
    }
    for (const [place, o] of step.inst.ops.entries()) {
      const mine = other.inst.ops[place];
      if (o.k !== "r" || (place === 0 && defines(step))) {
        continue;
      }
      if (mine?.k === "x") {
        lookups.push({ step: n, position, register: o.id, index: mine.id, table: mine.table });
      } else {
        direct = mine?.k === "r" && direct ? bind(direct, n, o.id, mine.id) : undefined;
      }
    }
  }
  if (!direct) {
    return undefined;
  }
  const spans = valueSpans(steps, reaching, heldSpan(shape.stays));
  const holder = (forced: Forced, register: number): number | undefined => [...forced].find(([, r]) => r === register)?.[0];
  const spanAt = (forced: Forced, position: number, register: number): Span | undefined => {
    const source = origin.get(position)?.get(register);
    if (source === undefined) {
      return spans.get(holder(forced, register) ?? -1);
    }
    const step = tail[source];
    return step?.pure ? spanOf(step.inst.op, step.inst.ops.slice(1).map((o) => (o.k === "r" ? spanAt(forced, source, o.id) : exactly(o)))) : undefined;
  };
  const inputs = (position: number, register: number): number[] => {
    const source = origin.get(position)?.get(register);
    const step = source === undefined ? undefined : tail[source];
    return source === undefined ? [register] : step?.pure ? step.reads.flatMap((r) => inputs(source, r)) : [];
  };
  const pinnings = (forced: Forced, free: number[]): Forced[] => {
    const [register, ...others] = free;
    return register === undefined ? [forced]
      : rest.filter((def) => spans.has(def) && !forced.has(def)).flatMap((def) => pinnings(new Map(forced).set(def, register), others));
  };
  const settle = (forced: Forced, pending: Lookup[]): Forced | undefined => {
    const [lookup, ...others] = pending;
    if (!lookup) {
      return forced;
    }
    for (const choice of lookup.table) {
      const bound = bind(forced, lookup.step, lookup.register, choice);
      const free = bound ? [...new Set(inputs(lookup.position, lookup.index))].filter((r) => r < STACK_POINTER && !incoming.has(r) && holder(bound, r) === undefined) : [];
      for (const pinned of bound && free.length <= MAX_PINNED ? pinnings(bound, free) : []) {
        const span = spanAt(pinned, lookup.position, lookup.index);
        const settled = span && span.lo === choice && span.hi === choice ? settle(pinned, others) : undefined;
        if (settled) {
          return settled;
        }
      }
    }
    return undefined;
  };
  const forced = settle(direct, lookups);
  if (!forced) {
    return undefined;
  }
  const tailWrites = new Set(staying.flatMap((position) => tail[position]?.writes ?? []));
  const pool = [...new Set([...written, ...tailWrites, ...forced.values()])].filter((r) => !incoming.has(r) && r !== mirror.register && r < STACK_POINTER);
  const rank = new Map(rest.map((n, position) => [n, position]));
  const readers = (def: number): number[] => rest.filter((n) => [...(reaching.get(n)?.values() ?? [])].includes(def)).map((n) => rank.get(n) ?? 0);
  const lastUse = (def: number): number => (forced.has(def) ? Infinity : Math.max(rank.get(def) ?? 0, ...readers(def)));
  const occupied = new Map<number, [number, number][]>();
  const assigned = new Map<number, number>();
  const place = (def: number, choices: number[]): boolean => {
    const start = rank.get(def) ?? 0;
    const end = lastUse(def);
    const register = choices.find((r) => !(occupied.get(r) ?? []).some(([f, t]) => start < t && f < end));
    if (register === undefined) {
      return false;
    }
    occupied.set(register, [...(occupied.get(register) ?? []), [start, end]]);
    assigned.set(def, register);
    return true;
  };
  const values = rest.filter((n) => steps[n] && defines(steps[n]));
  const original = (n: number): number[] => (steps[n]?.writes ?? []).filter((r) => r !== STACK_POINTER);
  if (values.some((n) => forced.has(n) && !place(n, [forced.get(n) ?? -1]))
    || values.some((n) => !forced.has(n) && !place(n, [...original(n).filter((r) => pool.includes(r)), ...pool]))) {
    return undefined;
  }
  const clobbered = new Set([...assigned.values(), ...tailWrites]);
  if (clobbered.has(mirror.register) || [...clobbered].some((r) => incoming.has(r)) || [...clobbered, ...written].some((r) => !deadFrom(code, r, shape.exitLine))) {
    return undefined;
  }
  const renamed = rest.map((n): LInst => {
    const step = steps[n];
    const target = assigned.get(n);
    const ops = (step?.inst.ops ?? []).map((o, position): MOperand => {
      if (o.k !== "r" || o.id === STACK_POINTER) {
        return o;
      }
      const source = reaching.get(n)?.get(o.id);
      return position === 0 && target !== undefined ? reg(target) : source === undefined ? o : reg(assigned.get(source) ?? o.id);
    });
    return { op: step?.inst.op ?? "", ops, labels: [] };
  });
  const unlabeled = (inst: LInst): LInst => ({ ...inst, labels: [] });
  const moved = (positions: number[]): LInst[] => positions.flatMap((position) => first[from + position] ?? []).map(unlabeled);
  const copy: LInst[] = mirror.copied ? [{ op: "move", ops: [reg(mirror.register), reg(STACK_POINTER)], labels: [] }] : [];
  const shared = moved(staying);
  const loop = [...first.slice(0, from).map(unlabeled), ...moved(hoisted), ...copy, ...shared];
  const [head] = loop;
  const [entry] = shared;
  const leave = code[shape.again];
  const repeat = code[shape.back];
  const pause = code[shape.back - 1];
  if (!head || !entry || !leave || !repeat || !pause) {
    return undefined;
  }
  head.labels = [...(first[0]?.labels ?? [])];
  entry.labels = [...entry.labels, shape.fresh];
  const dispatch = mirror.offset === 0
    ? { ...repeat, ops: repeat.ops.map((o) => (isPointer(o) ? reg(mirror.register) : o)) }
    : { ...repeat, op: `b${shape.left.cond}`, ops: [reg(mirror.register), num(shape.left.bound + mirror.offset)] };
  return [
    ...code.slice(0, shape.top),
    ...loop,
    pause,
    dispatch,
    { op: `b${INVERSE[leave.op.slice(1)]}`, ops: leave.ops, labels: [], target: shape.exit },
    ...renamed,
    { op: "j", ops: [], labels: [], target: { label: shape.fresh, yieldFirst: false } },
    ...code.slice(shape.again + 1 + shape.dropped),
  ];
};

export const shareLoopTails = (input: LInst[]): LInst[] | undefined => {
  const code = input.map((inst) => ({ ...inst, labels: [...inst.labels] }));
  const positions = new Map<number, number>();
  code.forEach((inst, n) => inst.labels.forEach((label) => positions.set(label, n)));
  const sources = code.map((): number[] => []);
  code.forEach((inst, n) => {
    if (inst.target) {
      sources[positions.get(inst.target.label) ?? code.length]?.push(n);
    }
  });
  const loopTop = (line: number): number | undefined => {
    const inst = code[line];
    const top = inst?.target && !inst.target.yieldFirst && inst.op !== "j" ? positions.get(inst.target.label) : undefined;
    return top !== undefined && top < line - 1 && code[line - 1]?.op === "yield" ? top : undefined;
  };
  const straight = (from: number, to: number): boolean =>
    code.slice(from, to + 1).every((inst, n) => (n === 0 || !sources[from + n]?.length) && (from + n >= to - 1 || (!inst.target && inst.op !== "yield" && inst.op !== "sleep")));
  const loops = code.flatMap((_, back) => {
    const top = loopTop(back);
    return top === undefined ? [] : [{ top, back }];
  });
  if (loops.length < 2 || !wholePointer(code)) {
    return undefined;
  }
  const fresh = code.reduce((least, inst) => Math.min(least, ...inst.labels, inst.target?.label ?? 0), 0) - 1;
  for (const [n, { top, back }] of loops.entries()) {
    const again = loops[n + 1]?.top === back + 1 ? loops[n + 1]?.back ?? -1 : -1;
    const next = code[again + 1];
    const left = pointerTest(code[back]);
    const stays = pointerTest(code[again]);
    if (again < 0 || !next || !left || !stays || !entersSecond(left, stays) || !INVERSE[code[again]?.op.slice(1) ?? ""]
      || !straight(top, back) || !straight(back + 1, again) || sources[back + 1]?.some((line) => line !== again)) {
      continue;
    }
    const first = code.slice(top, back - 1);
    const steps = code.slice(back + 1, again - 1).map(stepOf);
    if (!allDefined(steps) || steps.some((step) => step.inst.ops.some((o) => o.k === "x"))) {
      continue;
    }
    const jumps = next.op === "j" && next.target && !sources[again + 1]?.length;
    const marked = !jumps && next.labels.length === 0;
    const exit = jumps && next.target ? { ...next.target } : { label: next.labels[0] ?? fresh - 1, yieldFirst: false };
    const exitLine = jumps ? positions.get(exit.label) ?? code.length : again + 1;
    const spare = Array.from({ length: STACK_POINTER }, (_, r) => r).find((r) => !code.some((inst) => inst.ops.some((o) => mentions(o, r))));
    const mirrors: Mirror[] = [...pointerMirrors(first), ...(spare === undefined ? [] : [{ register: spare, offset: 0, copied: true }])];
    const shape: Shape = { code, top, first, back, again, exit, exitLine, dropped: jumps ? 1 : 0, fresh, steps, left, stays };
    const leading = first.map(stepOf);
    let best: { merged: LInst[]; gain: number } | undefined;
    for (let from = first.length - 1; from >= 0 && leading[from]; --from) {
      const tail = leading.slice(from);
      if (!allDefined(tail)) {
        break;
      }
      for (const kept of alignments(tail, steps)) {
        for (const mirror of mirrors) {
          const gain = kept.size - (mirror.copied ? 1 : 0);
          const merged = best && gain <= best.gain ? undefined : sharedTail(shape, from, tail, kept, mirror);
          if (merged) {
            best = { merged, gain };
          }
        }
      }
    }
    if (best) {
      if (marked) {
        next.labels.push(fresh - 1);
      }
      return best.merged;
    }
  }
  return undefined;
};
