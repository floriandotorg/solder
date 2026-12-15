import { game } from "../game";
import { branchConditions, pureOps } from "../ic10/semantics";
import { experimental } from "../level";
import type { LInst } from "./emit";
import { deadFrom } from "./loops";
import { num, reg, type MOperand } from "./mir";

const STACK_POINTER = 16;
const REGISTERS = 18;
const FIXED_DEVICE = /^d(\d+|b)$/;
const PIN_WRITES = new Set(["s", "ss"]);
const WRITES = new Set([...PIN_WRITES, "sb", "sbn", "sbs", "sd"]);
const PIN_READS = new Set(["l", "ls", "lr"]);
const READS = new Set([...PIN_READS, "lb", "lbn", "lbs", "lbns", "ld"]);
const LOADS = new Set([...READS, "get", "sdse", "sdns"]);
const PAUSES = new Set(["yield", "sleep"]);
const POINTER_STEPS: Record<string, number> = { push: 1, pop: -1, peek: 0 };
export const TRAPPING = new Set(["and", "or", "xor", "nor", "not", "srl", "sra", "sll", "sla", "rol", "ror", "ext", "ins"]);
const ANYWHERE = "*";
const STACK = "stack";
const MAX_VALUES = 4;
const MAX_COMBINATIONS = 64;
const MAX_PASSES = 1024;
const TICK_MARGIN = 8;

type Values = number[];
type State = Map<number, Values>;
type Access = { reads: number[]; writes: number[]; place?: string; stores: boolean };
type Shape = { code: LInst[]; entry: number; top: number; pause: number; back: number; rest: number; restart: number; finals: LInst[] };

const allDefined = <T>(items: (T | undefined)[]): items is T[] => items.every((item) => item !== undefined);

export const positionsOf = (code: LInst[]): Map<number, number> => new Map(code.flatMap((inst, n) => inst.labels.map((label): [number, number] => [label, n])));

const pauses = (inst: LInst | undefined): boolean => !!inst && PAUSES.has(inst.op);

const fixed = (o: MOperand): boolean => o.k === "n" || (o.k === "d" && FIXED_DEVICE.test(o.text));

const sameOperand = (a: MOperand | undefined, b: MOperand | undefined): boolean =>
  !!a && !!b && ((a.k === "r" && b.k === "r" && a.id === b.id) || (a.k === "n" && b.k === "n" && Object.is(a.v, b.v)) || (a.k === "d" && b.k === "d" && a.text === b.text));

const operandRegisters = (o: MOperand): number[] => {
  if (o.k === "r") {
    return [o.id];
  }
  if (o.k === "x") {
    return [o.id, ...o.table];
  }
  const pin = o.k === "d" ? /^dr(\d+)$/.exec(o.text)?.[1] : undefined;
  return pin === undefined ? [] : [Number(pin)];
};

const accessOf = (inst: LInst): Access | undefined => {
  if (inst.target) {
    return undefined;
  }
  const [dest, ...sources] = inst.ops;
  const device = inst.ops.find((o) => o.k === "d");
  const pin = device?.k === "d" && FIXED_DEVICE.test(device.text) ? device.text : ANYWHERE;
  const all = inst.ops.flatMap(operandRegisters);
  if (PAUSES.has(inst.op)) {
    return { reads: all, writes: [], place: ANYWHERE, stores: true };
  }
  if (inst.op === "push") {
    return { reads: [...all, STACK_POINTER], writes: [STACK_POINTER], place: STACK, stores: true };
  }
  if (inst.op === "put") {
    return { reads: all, writes: [], place: pin === "db" ? STACK : ANYWHERE, stores: true };
  }
  if (WRITES.has(inst.op)) {
    return { reads: all, writes: [], place: PIN_WRITES.has(inst.op) ? pin : ANYWHERE, stores: true };
  }
  if (dest?.k !== "r") {
    return undefined;
  }
  const reads = sources.flatMap(operandRegisters);
  if (inst.op === "pop" || inst.op === "peek") {
    return { reads: [STACK_POINTER], writes: inst.op === "pop" ? [dest.id, STACK_POINTER] : [dest.id], place: STACK, stores: false };
  }
  if (inst.op === "get") {
    return { reads, writes: [dest.id], place: pin === "db" ? STACK : ANYWHERE, stores: false };
  }
  if (LOADS.has(inst.op)) {
    return { reads, writes: [dest.id], place: PIN_READS.has(inst.op) ? pin : ANYWHERE, stores: false };
  }
  return pureOps[inst.op] ? { reads, writes: [dest.id], stores: false } : undefined;
};

const commute = (a: Access, b: Access): boolean => {
  const registers = !a.writes.some((r) => b.reads.includes(r) || b.writes.includes(r)) && !b.writes.some((r) => a.reads.includes(r));
  const effects = !a.place || !b.place || (!a.stores && !b.stores)
    || (experimental() && a.stores && b.stores && a.place !== ANYWHERE && b.place !== ANYWHERE && a.place !== b.place);
  return registers && effects;
};

const valuesOf = (o: MOperand | undefined, state: State): Values | undefined => (o?.k === "n" ? [o.v] : o?.k === "r" ? state.get(o.id) : undefined);

const combinations = (inputs: Values[]): number[][] | undefined => {
  let rows: number[][] = [[]];
  for (const values of inputs) {
    rows = rows.flatMap((row) => values.map((value) => [...row, value]));
    if (rows.length > MAX_COMBINATIONS) {
      return undefined;
    }
  }
  return rows;
};

const evaluate = (inst: LInst, inputs: Values[]): Values | undefined => {
  const rows = combinations(inputs);
  const operation = pureOps[inst.op];
  if (!rows || !operation) {
    return undefined;
  }
  const results: number[] = [];
  try {
    for (const row of rows) {
      const value = operation.eval(row);
      if (!results.some((other) => Object.is(other, value))) {
        results.push(value);
      }
    }
  } catch {
    return undefined;
  }
  return results;
};

const advance = (inst: LInst | undefined, state: State, guarded = false): boolean => {
  if (!inst || inst.target) {
    return false;
  }
  const [dest, ...sources] = inst.ops;
  const shift = POINTER_STEPS[inst.op];
  if (shift !== undefined) {
    if (inst.op !== "push") {
      if (dest?.k !== "r" || dest.id === STACK_POINTER) {
        return false;
      }
      state.delete(dest.id);
    }
    const pointer = state.get(STACK_POINTER);
    if (pointer && shift) {
      state.set(STACK_POINTER, pointer.map((value) => value + shift));
    }
    return true;
  }
  if (WRITES.has(inst.op) || PAUSES.has(inst.op) || inst.op === "put") {
    return true;
  }
  const operation = pureOps[inst.op];
  if (dest?.k !== "r" || !(operation || LOADS.has(inst.op))) {
    return false;
  }
  if (!operation) {
    state.delete(dest.id);
    return true;
  }
  if (sources.length !== operation.arity) {
    return false;
  }
  const inputs = sources.map((o) => valuesOf(o, state));
  if (allDefined(inputs)) {
    const results = evaluate(inst, inputs);
    if (!results) {
      return false;
    }
    if (results.length > MAX_VALUES) {
      state.delete(dest.id);
    } else {
      state.set(dest.id, results);
    }
    return true;
  }
  if (guarded && TRAPPING.has(inst.op)) {
    return false;
  }
  if (operation.boolResult) {
    state.set(dest.id, [0, 1]);
  } else {
    state.delete(dest.id);
  }
  return true;
};

const decide = (inst: LInst | undefined, state: State): boolean | undefined => {
  const condition = branchConditions[inst?.op.slice(1) ?? ""];
  if (!inst || !condition || inst.ops.length !== condition.arity) {
    return undefined;
  }
  const inputs = inst.ops.map((o) => valuesOf(o, state));
  const rows = allDefined(inputs) ? combinations(inputs) : undefined;
  if (!rows) {
    return undefined;
  }
  const outcomes = new Set(rows.map((row) => condition.test(row)));
  return outcomes.size === 1 ? outcomes.has(true) : undefined;
};

const simulate = (shape: Shape, watch: number): { exit: State; seen: State[] } | undefined => {
  const { code, entry, top, back } = shape;
  const state: State = new Map();
  const seen: State[] = [];
  for (let n = entry; n < top; ++n) {
    if (!advance(code[n], state)) {
      return undefined;
    }
  }
  for (let pass = 0; pass < MAX_PASSES; ++pass) {
    for (let n = top; n < back; ++n) {
      if (!advance(code[n], state)) {
        return undefined;
      }
      if (n === watch) {
        seen.push(new Map(state));
      }
    }
    const taken = decide(code[back], state);
    if (taken === undefined) {
      return undefined;
    }
    if (!taken) {
      return { exit: state, seen };
    }
  }
  return undefined;
};

export type Repeat = { top: number; back: number; times: number };

export const longestTick = (code: LInst[], repeat?: Repeat): number => {
  const positions = positionsOf(code);
  const lengths = new Map<number, number>();
  const visit = (n: number): number => {
    const inst = code[n];
    if (!inst || inst.op === "__end") {
      return 0;
    }
    const cached = lengths.get(n);
    if (cached !== undefined) {
      return cached;
    }
    lengths.set(n, Infinity);
    const next = pauses(inst) || inst.op === "j" ? 0 : visit(n + 1);
    const taken = inst.target && !inst.target.yieldFirst && n !== repeat?.back ? visit(positions.get(inst.target.label) ?? code.length) : 0;
    const extra = repeat && n === repeat.top ? (repeat.times - 1) * (repeat.back - repeat.top + 1) : 0;
    const length = 1 + extra + Math.max(next, taken);
    lengths.set(n, length);
    return length;
  };
  return code.reduce((longest, _, n) => Math.max(longest, visit(n)), 0);
};

export const withinBudget = (before: LInst[], after: LInst[], repeats: Repeat[] = []): boolean => {
  const longest = longestTick(before, repeats[0]);
  return Number.isFinite(longest) && longestTick(after, repeats[1]) <= Math.max(longest, game.limits.instructionsPerTick - TICK_MARGIN);
};

export const dead = (code: LInst[], register: number, from: number): boolean =>
  deadFrom(code.map((inst) => (POINTER_STEPS[inst.op] === undefined ? inst : { ...inst, ops: [...inst.ops, reg(STACK_POINTER)] })), register, from);

const crossesPause = (inst: LInst | undefined): boolean =>
  !!inst && !inst.target && !!pureOps[inst.op] && !TRAPPING.has(inst.op) && inst.ops.every((o) => o.k === "r" || o.k === "n");

const constantWrite = (inst: LInst | undefined): inst is LInst =>
  !!inst && !inst.target && WRITES.has(inst.op) && inst.ops.every(fixed);

const constantMove = (inst: LInst): boolean => inst.op === "move" && inst.ops.length === 2 && inst.ops[0]?.k === "r" && inst.ops[1]?.k === "n";

const matches = (inst: LInst | undefined, final: LInst | undefined): boolean => {
  const value = inst?.ops.at(-1);
  return !!inst && !!final && !inst.target && inst.op === final.op && inst.ops.length === final.ops.length
    && inst.ops.slice(0, -1).every((o, n) => sameOperand(o, final.ops[n])) && (value?.k === "r" || sameOperand(value, final.ops.at(-1)));
};

const shapesOf = (code: LInst[]): Shape[] => {
  const positions = positionsOf(code);
  const sources = code.map((): number[] => []);
  code.forEach((inst, n) => {
    if (inst.target) {
      sources[positions.get(inst.target.label) ?? code.length]?.push(n);
    }
  });
  return code.flatMap((branch, back): Shape[] => {
    const top = branch.target && !branch.target.yieldFirst && branchConditions[branch.op.slice(1)] ? positions.get(branch.target.label) : undefined;
    if (top === undefined || top >= back) {
      return [];
    }
    let pause = back - 1;
    while (pause > top && crossesPause(code[pause])) {
      --pause;
    }
    let rest = back + 1;
    while (constantWrite(code[rest])) {
      ++rest;
    }
    const restart = rest + 1;
    const jump = code[restart];
    const entry = jump?.op === "j" && jump.target && !jump.target.yieldFirst ? positions.get(jump.target.label) : undefined;
    const finals = code.slice(back + 1, rest);
    if (entry === undefined || entry > top || pause <= top || !finals.length || !pauses(code[pause]) || !pauses(code[rest])) {
      return [];
    }
    const enclosed = code.slice(entry, restart + 1).every((inst, offset) => {
      const n = entry + offset;
      const entered = sources[n] ?? [];
      return (n === back || n === restart || !inst.target) && (n === entry || (n === top ? entered.every((from) => from === back) : !entered.length));
    });
    return enclosed ? [{ code, entry, top, pause, back, rest, restart, finals }] : [];
  });
};

const freshLabel = (code: LInst[]): number => code.reduce((least, inst) => Math.min(least, ...inst.labels, inst.target?.label ?? 0), 0) - 1;

const replayable = (inst: LInst): boolean =>
  inst.ops[0]?.k === "r" && (pureOps[inst.op] ? inst.ops.every((o) => o.k === "r" || o.k === "n") : READS.has(inst.op) && inst.ops.slice(1).every(fixed));

const splitTail = (body: LInst[], accesses: Access[], start: number, finals: LInst[]): { front: LInst[]; tail: LInst[]; paired: Map<LInst, LInst> } | undefined => {
  const paired = new Map<LInst, LInst>();
  const hoisted = new Set<number>();
  for (let n = start; n < body.length; ++n) {
    const inst = body[n];
    const final = finals[paired.size];
    if (inst && final && matches(inst, final)) {
      paired.set(inst, final);
    } else if (inst && !replayable(inst)) {
      hoisted.add(n);
    }
  }
  if (paired.size !== finals.length) {
    return undefined;
  }
  const pending = [...hoisted];
  while (pending.length > 0) {
    const moved = pending.pop() ?? 0;
    const access = accesses[moved];
    for (let n = start; n < moved; ++n) {
      const crossed = body[n];
      const other = accesses[n];
      if (!crossed || !other || !access || hoisted.has(n) || commute(other, access)) {
        continue;
      }
      if (paired.has(crossed)) {
        return undefined;
      }
      hoisted.add(n);
      pending.push(n);
    }
  }
  return {
    front: body.filter((_, n) => n < start || hoisted.has(n)),
    tail: body.filter((_, n) => n >= start && !hoisted.has(n)),
    paired,
  };
};

const stepAmount = (inst: LInst, register: number): number | undefined => {
  const [dest, left, right] = inst.ops;
  const own = (o: MOperand | undefined): boolean => o?.k === "r" && o.id === register;
  if (!own(dest) || inst.ops.length !== 3 || !own(left) || right?.k !== "n") {
    return undefined;
  }
  return inst.op === "add" ? right.v : inst.op === "sub" ? -right.v : undefined;
};

const replayTail = (shape: Shape): LInst[] | undefined => {
  const { code, entry, top, pause, back, rest, restart, finals } = shape;
  const body = code.slice(top, pause);
  const updates = code.slice(pause + 1, back);
  const setup = code.slice(entry, top);
  const branch = code[back];
  const accesses = body.map(accessOf);
  if (!branch?.target || code[pause]?.op !== "yield" || code[rest]?.op !== "yield" || top < 1 || !setup.every(constantMove) || !allDefined(accesses)) {
    return undefined;
  }
  const run = simulate(shape, -1);
  if (!run) {
    return undefined;
  }
  const initial = new Map(setup.flatMap((inst): [number, number][] => {
    const [target, value] = inst.ops;
    return target?.k === "r" && value?.k === "n" ? [[target.id, value.v]] : [];
  }));
  const label = freshLabel(code);
  let best: LInst[] | undefined;
  for (let start = body.length - 1; start >= 0; --start) {
    const split = splitTail(body, accesses, start, finals);
    if (!split?.tail.length) {
      continue;
    }
    const { front, tail, paired } = split;
    const replayed = [...tail, ...updates];
    const written = new Set(replayed.flatMap((inst) => accessOf(inst)?.writes ?? []));
    const primes = new Map<number, number>();
    let sound = true;
    for (const [register, value] of initial) {
      const writers = replayed.filter((inst) => accessOf(inst)?.writes.includes(register));
      const amount = writers[0] ? stepAmount(writers[0], register) : 0;
      if (dead(code, register, top)) {
        continue;
      }
      if (writers.length > 1 || amount === undefined) {
        sound = false;
        break;
      }
      const known = run.exit.get(register);
      if (!(known?.length === 1 && Object.is(known[0], value - amount))) {
        primes.set(register, value - amount);
      }
    }
    let state: State | undefined;
    for (let attempt = 0; sound && !state && attempt <= finals.length; ++attempt) {
      const trial: State = new Map([...run.exit, ...[...primes].map(([register, value]): [number, Values] => [register, [value]])]);
      const defined = new Set<number>();
      let missing: [number, number] | undefined;
      for (const inst of replayed) {
        const wanted = paired.get(inst)?.ops.at(-1);
        const value = inst.ops.at(-1);
        const actual = wanted ? valuesOf(value, trial) : undefined;
        if (wanted?.k === "n" && !(actual?.length === 1 && Object.is(actual[0], wanted.v))) {
          if (value?.k === "r" && !primes.has(value.id) && !defined.has(value.id)) {
            missing = [value.id, wanted.v];
          } else {
            sound = false;
          }
          break;
        }
        if (!advance(inst, trial, true)) {
          sound = false;
          break;
        }
        accessOf(inst)?.writes.forEach((register) => defined.add(register));
      }
      if (missing) {
        primes.set(...missing);
      } else if (sound) {
        state = trial;
      }
    }
    if (!state || decide(branch, state) !== true) {
      continue;
    }
    const [head, ...others] = front.length ? [...front, ...tail] : tail;
    const reentry = front.length ? tail[0] : head;
    if (!head || !reentry) {
      continue;
    }
    const first = code[top];
    const relabel = (inst: LInst): LInst => ({ ...inst, labels: [...(inst === head ? first?.labels ?? [] : []), ...(inst === reentry ? [label] : [])] });
    const result: LInst[] = [
      ...code.slice(0, top),
      ...[head, ...others].map(relabel),
      ...updates.map((inst) => ({ ...inst, labels: [] })),
      { ...branch, labels: [], target: { ...branch.target, yieldFirst: true } },
      ...[...primes].map(([register, value]): LInst => ({ op: "move", ops: [reg(register), num(value)], labels: [] })),
      { op: "j", ops: [], labels: [], target: { label, yieldFirst: true } },
      ...code.slice(restart + 1),
    ];
    const settled = Array.from({ length: REGISTERS }, (_, register) => register).every((register) => {
      if (dead(result, register, top)) {
        return true;
      }
      const expected = initial.get(register);
      const actual = state?.get(register);
      return expected === undefined ? !primes.has(register) && !written.has(register) : actual?.length === 1 && Object.is(actual[0], expected);
    });
    if (settled && result.length < code.length && (!best || result.length < best.length) && withinBudget(code, result)) {
      best = result;
    }
  }
  return best;
};

const replayWrites = (shape: Shape): LInst[] | undefined => {
  const { code, entry, top, pause, back, rest, restart, finals } = shape;
  const branch = code[back];
  const closing = code[rest];
  const origin = code[restart]?.target;
  if (!branch?.target || !closing || !origin) {
    return undefined;
  }
  for (let end = top + finals.length; end <= pause; ++end) {
    const start = end - finals.length;
    const segment = code.slice(start, end);
    const resume = code[end];
    const entered = code[start];
    if (!resume || !entered || resume.op !== closing.op || resume.ops.length !== closing.ops.length || !resume.ops.every((o, n) => sameOperand(o, closing.ops[n]))
      || !resume.ops.every(fixed) || segment.some((inst, n) => !matches(inst, finals[n]))) {
      continue;
    }
    const merged = end !== pause && code[pause]?.op === "yield";
    const primes = new Map<number, number>();
    const clash = segment.some((inst, n) => {
      const value = inst.ops.at(-1);
      const wanted = finals[n]?.ops.at(-1);
      if (value?.k !== "r" || wanted?.k !== "n") {
        return false;
      }
      const earlier = primes.get(value.id);
      primes.set(value.id, wanted.v);
      return earlier !== undefined && !Object.is(earlier, wanted.v);
    });
    if (clash || finals.length - primes.size + Number(merged) <= 0 || (merged && (top < 1 || start < 1)) || [...primes.keys()].some((register) => !dead(code, register, entry))) {
      continue;
    }
    const run = simulate(shape, end);
    if (!run) {
      continue;
    }
    const guards = [...run.exit].flatMap(([register, values]): [number, number][] => {
      const [value] = values;
      const distinct = value !== undefined && values.length === 1 && !Number.isNaN(value) && !primes.has(register)
        && run.seen.every((state) => state.get(register)?.every((other) => other !== value));
      return distinct ? [[register, value]] : [];
    });
    const [guard] = guards;
    if (!guard) {
      continue;
    }
    const label = freshLabel(code);
    const result: LInst[] = [
      ...code.slice(0, start),
      { ...entered, labels: [...entered.labels, label] },
      ...code.slice(start + 1, end + 1),
      { op: "beq", ops: [reg(guard[0]), num(guard[1])], labels: [], target: { label: origin.label, yieldFirst: false } },
      ...code.slice(end + 1, back).filter((_, n) => !(merged && end + 1 + n === pause)),
      { ...branch, target: { ...branch.target, yieldFirst: merged } },
      ...[...primes].map(([register, value]): LInst => ({ op: "move", ops: [reg(register), num(value)], labels: [] })),
      { op: "j", ops: [], labels: [], target: { label, yieldFirst: merged } },
      ...code.slice(restart + 1),
    ];
    if (result.length < code.length && withinBudget(code, result)) {
      return result;
    }
  }
  return undefined;
};

export const foldEpilogue = (code: LInst[]): LInst[] | undefined => {
  let best: LInst[] | undefined;
  for (const shape of shapesOf(code)) {
    for (const folded of [replayTail(shape), replayWrites(shape)]) {
      if (folded && (!best || folded.length < best.length)) {
        best = folded;
      }
    }
  }
  return best;
};
