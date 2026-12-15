import type { ReadFact } from "../game";
import { pureOps } from "../ic10/semantics";
import { experimental } from "../level";
import type { LInst } from "./emit";
import { deadFrom, mentions } from "./loops";
import { num, reg, type MOperand } from "./mir";

const STACK_POINTER = 16;
const MAX_COUNT = 512;
const MAX_STEP = 2 ** 20;

type Span = { lo: number; hi: number };

const FACT_SPANS: Record<ReadFact, Span> = {
  whole: { lo: 0, hi: Infinity },
  positive: { lo: 0, hi: Infinity },
  unit: { lo: 0, hi: 1 },
  flag: { lo: 0, hi: 1 },
};

const ORDERINGS: Record<string, (a: number, b: number) => boolean> = {
  lt: (a, b) => a < b,
  gt: (a, b) => a > b,
  le: (a, b) => a <= b,
  ge: (a, b) => a >= b,
};

const REGISTER_LOADS = new Set(["l", "lb", "lbn", "ls", "lbs", "lbns", "ld", "lr", "get", "pop", "peek"]);

const literal = (o: MOperand | undefined): number | undefined => (o?.k === "n" && o.text === undefined && Number.isFinite(o.v) ? o.v : undefined);

const register = (o: MOperand | undefined): number | undefined => (o?.k === "r" && o.id < STACK_POINTER ? o.id : undefined);

type Comparison = { subject: number; cond: string; bound: number };

const comparison = (inst: LInst | undefined): Comparison | undefined => {
  if (!inst?.target || !inst.op.startsWith("b") || inst.op.endsWith("al")) {
    return undefined;
  }
  const zero = inst.op.endsWith("z");
  const cond = inst.op.slice(1, zero ? -1 : undefined);
  const subject = register(inst.ops[0]);
  const bound = zero ? 0 : literal(inst.ops[1]);
  return ORDERINGS[cond] && subject !== undefined && bound !== undefined && inst.ops.length === (zero ? 1 : 2) ? { subject, cond, bound } : undefined;
};

const iterations = (start: number, step: number, test: Comparison): number | undefined => {
  const holds = ORDERINGS[test.cond];
  let value = start;
  for (let n = 1; n <= MAX_COUNT && holds; ++n) {
    value += step;
    if (!holds(value, test.bound)) {
      return n;
    }
  }
  return undefined;
};

const renamed = (inst: LInst, from: number, to: number): LInst => ({
  ...inst,
  labels: [...inst.labels],
  ops: inst.ops.map((o) => (o.k === "r" && o.id === from ? reg(to) : o)),
});

const definedBeforeRead = (body: LInst[], subject: number): boolean => {
  let defined = false;
  return body.every((inst) => {
    const defines = !!pureOps[inst.op] || REGISTER_LOADS.has(inst.op);
    const reads = inst.ops.some((o, n) => (n > 0 || !defines) && mentions(o, subject));
    if (reads && !defined) {
      return false;
    }
    defined ||= defines && register(inst.ops[0]) === subject;
    return true;
  });
};

export const countInGuard = (input: LInst[]): LInst[] | undefined => {
  if (!experimental()) {
    return undefined;
  }
  const positions = new Map<number, number>();
  input.forEach((inst, n) => inst.labels.forEach((label) => positions.set(label, n)));
  const sources = input.map((): number[] => []);
  input.forEach((inst, n) => {
    if (inst.target) {
      sources[positions.get(inst.target.label) ?? input.length]?.push(n);
    }
  });
  const entered = (line: number): boolean => (sources[line]?.length ?? 0) > 0;
  for (const [back, test] of input.entries()) {
    const loop = comparison(test);
    const top = test.target && !test.target.yieldFirst ? positions.get(test.target.label) : undefined;
    const update = input[back - 1];
    const init = top === undefined ? undefined : input[top - 1];
    const guard = top === undefined ? undefined : input[top - 2];
    const entry = comparison(guard);
    const counter = loop?.subject;
    const step = literal(update?.ops[2]);
    const start = literal(init?.ops[1]);
    if (!loop || !test.target || top === undefined || !update || !init || !guard?.target || !entry || counter === undefined || step === undefined || start === undefined
      || update.op !== "add" || register(update.ops[0]) !== counter || register(update.ops[1]) !== counter
      || init.op !== "move" || register(init.ops[0]) !== counter || entry.subject === counter
      || entered(top - 1) || sources[top]?.some((line) => line !== back)) {
      continue;
    }
    const subject = entry.subject;
    const body = input.slice(top, back - 1);
    if (body.some((inst, n) => inst.target || (n > 0 && entered(top + n)) || inst.ops.some((o) => o.k === "x" || (o.k === "d" && o.text.startsWith("dr")) || mentions(o, counter)))
      || entered(back - 1) || entered(back) || !definedBeforeRead(body, subject) || !deadFrom(input, counter, back + 1) || !deadFrom(input, subject, back + 1)) {
      continue;
    }
    let origin = top - 3;
    while (origin >= 0 && !input[origin]?.ops.some((o) => mentions(o, subject))) {
      --origin;
    }
    const source = input[origin];
    const fact = source?.op === "l" && register(source.ops[0]) === subject && !input.slice(origin + 1, top - 1).some((_, n) => entered(origin + 1 + n))
      ? source.fact : undefined;
    const count = iterations(start, step, loop);
    if (!fact || !count) {
      continue;
    }
    const known = FACT_SPANS[fact];
    const rising = entry.cond === "ge" || entry.cond === "gt";
    const lo = Math.floor(rising ? known.lo : entry.bound);
    const hi = Math.ceil(rising ? entry.bound : known.hi);
    const stride = hi - lo + 1;
    const limit = rising ? lo + count * stride : hi - count * stride;
    if (!Number.isFinite(stride) || stride < 1 || stride > MAX_STEP || Math.abs(limit) > MAX_STEP * MAX_COUNT) {
      continue;
    }
    const label = Math.min(0, ...input.flatMap((inst) => [...inst.labels, inst.target?.label ?? 0])) - 1;
    const after = input[back + 1];
    const tail = input[back + 2];
    const reenters = !!guard.target.yieldFirst && after?.op === "yield" && !entered(back + 1) && !!tail?.labels.includes(guard.target.label)
      && ORDERINGS[entry.cond]?.(limit, entry.bound) === true;
    const pausing = reenters && body.length > 1 && body.at(-1)?.op === "yield";
    const kept = pausing ? body.slice(0, -1) : body;
    const advance: LInst = { op: "add", ops: [reg(subject), reg(subject), num(rising ? stride : -stride)], labels: [...update.labels] };
    const repeat: LInst = { ...test, op: rising ? "blt" : "bgt", ops: [reg(subject), num(limit)], labels: [...test.labels], target: { ...test.target, yieldFirst: pausing } };
    const exit: LInst[] = after && reenters ? [{ op: "j", ops: [], labels: [...after.labels], target: { label, yieldFirst: pausing } }] : [];
    return [
      ...input.slice(0, top - 2),
      { ...guard, labels: [...guard.labels, ...(reenters ? [label] : [])] },
      ...kept.map((inst) => renamed(inst, subject, counter)),
      advance,
      repeat,
      ...exit,
      ...input.slice(back + 1 + exit.length),
    ];
  }
  return undefined;
};
