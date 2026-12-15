import { FLAG_READS } from "../game";
import { experimental } from "../level";
import { formatOperand, type LInst } from "./emit";
import { indirect, num, reg, type MOperand } from "./mir";

const POINTER = 16;
const SCRATCH = 2;
const STORES = new Set(["s", "sb", "sbn"]);
const LOADS = new Set(["l", "lb", "lbn", "ls"]);
const NEGATED: Record<string, string> = { eq: "ne", ne: "eq" };
const TESTS = new Set(["lt", "gt", "le", "ge", "eq", "ne"]);

type Test = { cond: string; rest: MOperand[]; exits: boolean };
type Step = { load?: LInst; test?: Test; inst: LInst };
type Pair = { first: Step; second: Step; early: boolean; late: boolean };

const text = (o: MOperand): string => formatOperand(o, new Map());

const mentionsPointer = (inst: LInst): boolean =>
  inst.ops.some((o) => (o.k === "r" && o.id === POINTER) || (o.k === "x" && (o.id === POINTER || o.table.includes(POINTER))) || (o.k === "d" && o.text.startsWith("dr")));

const testOf = (branch: LInst, register: number, exits: boolean): Test | undefined => {
  const zero = branch.op.endsWith("z");
  const cond = branch.op.slice(1, zero ? -1 : undefined);
  const [subject, ...others] = branch.ops;
  const rest = zero ? [num(0)] : others;
  if (!branch.op.startsWith("b") || !TESTS.has(cond) || subject?.k !== "r" || subject.id !== register || rest.length !== 1 || rest.some((o) => o.k !== "n")) {
    return undefined;
  }
  return { cond, rest, exits };
};

const readSteps = (code: LInst[]): Step[] | undefined => {
  const position = new Map(code.flatMap((inst, n) => inst.labels.map((label) => [label, n] as const)));
  const lands = (inst: LInst | undefined, index: number, pausing: boolean): boolean =>
    !!inst?.target && inst.target.yieldFirst === pausing && position.get(inst.target.label) === index;
  const steps: Step[] = [];
  const starts: number[] = [];
  let n = 0;
  while (n < code.length) {
    const inst = code[n];
    const next = code[n + 1];
    const after = code[n + 2];
    const target = inst?.ops[0];
    if (!inst || mentionsPointer(inst)) {
      return undefined;
    }
    starts.push(n);
    if (STORES.has(inst.op) && !inst.target && inst.ops.every((o) => o.k === "d" || o.k === "n")) {
      steps.push({ inst });
      ++n;
    } else if (LOADS.has(inst.op) && target?.k === "r" && next && lands(next, n, true) && next.op !== "j") {
      const test = testOf(next, target.id, false);
      if (!test) {
        return undefined;
      }
      steps.push({ inst, load: inst, test });
      n += 2;
    } else if (LOADS.has(inst.op) && target?.k === "r" && next && after?.op === "j" && lands(after, n, true) && (lands(next, n + 3, false) || (n + 3 === code.length && lands(next, 0, false)))) {
      const test = testOf(next, target.id, true);
      if (!test) {
        return undefined;
      }
      steps.push({ inst, load: inst, test });
      n += 3;
    } else if (inst.op === "j" && n === code.length - 1 && lands(inst, 0, false)) {
      starts.pop();
      ++n;
    } else {
      return undefined;
    }
  }
  const expected = new Set([0, ...steps.flatMap((step, index) => (step.load ? [starts[index] ?? -1] : []))]);
  const exits = new Set(steps.flatMap((step, index) => (step.test?.exits ? [(starts[index] ?? 0) + 3] : [])));
  const targeted = code.flatMap((inst) => (inst.target ? [position.get(inst.target.label) ?? -1] : []));
  return targeted.every((index) => expected.has(index) || exits.has(index)) ? steps : undefined;
};

const sameTest = (a: Test | undefined, b: Test | undefined): boolean =>
  !!a && !!b && a.cond === b.cond && a.exits === b.exits && a.rest.map(text).join() === b.rest.map(text).join();

const pairUp = (first: Step, second: Step): Pair | undefined => {
  const a = first.inst;
  const b = second.inst;
  if (a.op !== b.op || a.ops.length !== b.ops.length || !first.load !== !second.load) {
    return undefined;
  }
  let early = false;
  let late = false;
  for (const [index, x] of a.ops.entries()) {
    const y = b.ops[index];
    if (!y || x.k !== y.k) {
      return undefined;
    }
    if (text(x) === text(y) || (index === 0 && x.k === "r")) {
      continue;
    }
    const values = [text(x), text(y)].map((t) => (x.k === "d" ? t.replace(/^d(?=[01]$)/, "") : t));
    if ((x.k !== "d" && x.k !== "n") || (x.k === "n" && x.text !== undefined) || !["0,1", "1,0"].includes(values.join())) {
      return undefined;
    }
    early ||= values[0] === "0";
    late ||= values[0] === "1";
  }
  return early && late ? undefined : { first, second, early, late };
};

const polarity = (pair: Pair): { exits: boolean; conds: [string, string] } | undefined => {
  const [a, b] = [pair.first.test, pair.second.test];
  if (!a || !b) {
    return undefined;
  }
  for (const exits of [a.exits, b.exits]) {
    const conds = [a, b].map((test) => (test.exits === exits ? test.cond : NEGATED[test.cond]));
    const [x, y] = conds;
    if (x && y) {
      return { exits, conds: [x, y] };
    }
  }
  return undefined;
};

const MIRRORED: Record<string, string> = { lt: "gt", gt: "lt", le: "ge", ge: "le", eq: "eq", ne: "ne" };

const comparesTwice = (pair: Pair): boolean => {
  const { first, second } = pair;
  const chosen = polarity(pair);
  if (!first.load || !first.test || !second.test || !chosen || sameTest(first.test, second.test)) {
    return false;
  }
  return !(chosen.conds[0] === NEGATED[chosen.conds[1]] && text(first.test.rest[0] ?? num(0)) === text(second.test.rest[0] ?? num(1)));
};

const mirrored = (pair: Pair): boolean => {
  const chosen = polarity(pair);
  return !!chosen && !chosen.exits && MIRRORED[chosen.conds[0]] === chosen.conds[1];
};

const fold = (pairs: Pair[]): LInst[] | undefined => {
  const lastEarly = pairs.findLastIndex((pair) => pair.early);
  const firstLate = pairs.findIndex((pair) => pair.late);
  if (firstLate >= 0 && lastEarly > firstLate) {
    return undefined;
  }
  const flip = firstLate >= 0 ? firstLate : lastEarly + 1;
  const twice = pairs.filter(comparesTwice);
  const [swapped] = twice.length === 1 ? twice.filter((pair) => pairs.indexOf(pair) >= flip && mirrored(pair)) : [];
  const [near, far] = [swapped?.first.test?.rest[0], swapped?.second.test?.rest[0]];
  const result: LInst[] = [];
  let label = -1_000_000;
  const phased = (inst: LInst, other: LInst): MOperand[] => inst.ops.map((o, index) => {
    const twin = other.ops[index];
    if (!twin || text(o) === text(twin) || o.k === "r") {
      return o;
    }
    return o.k === "d" ? { k: "d", text: `dr${POINTER}` } : reg(POINTER);
  });
  pairs.forEach((pair, index) => {
    if (index === flip && near && far) {
      result.push({ op: "select", ops: [indirect(POINTER, [0, 1]), reg(POINTER), far, near], labels: [] });
    }
    if (index === flip) {
      result.push({ op: "sub", ops: [reg(POINTER), num(1), reg(POINTER)], labels: [] });
    }
    const { first, second } = pair;
    const ops = phased(first.inst, second.inst);
    if (!first.load || !first.test || !second.test) {
      result.push({ op: first.inst.op, ops, labels: [] });
      return;
    }
    const own = --label;
    const back = { label: own, yieldFirst: true };
    const seen = index >= flip ? 1 : 0;
    const reading = pair === swapped && near && far ? indirect(POINTER, [0, 1]) : reg(SCRATCH);
    result.push({ op: first.inst.op, ops: [reading, ...ops.slice(1)], labels: [own] });
    const chosen = polarity(pair);
    const shared = sameTest(first.test, second.test) ? (first.test.exits ? NEGATED[first.test.cond] : first.test.cond) : undefined;
    if (shared) {
      result.push({ op: `b${shared}`, ops: [reg(SCRATCH), ...first.test.rest], target: back, labels: [] });
    } else if (sameTest(first.test, second.test)) {
      result.push({ op: `s${first.test.cond}`, ops: [reg(SCRATCH), reg(SCRATCH), ...first.test.rest], labels: [] });
      result.push({ op: "beq", ops: [reg(SCRATCH), num(0)], target: back, labels: [] });
    } else if (!chosen) {
      result.length = 0;
      result.push({ op: "__fail", ops: [], labels: [] });
    } else if (chosen.conds[0] === NEGATED[chosen.conds[1]] && text(first.test.rest[0] ?? num(0)) === text(second.test.rest[0] ?? num(1))) {
      const [mine] = chosen.conds;
      const flag = experimental() && text(first.test.rest[0] ?? num(1)) === "0" && first.inst.op === "l" && FLAG_READS.has(text(first.inst.ops[2] ?? num(0)));
      const waitsOnTruth = ((mine === "eq") !== chosen.exits) !== flag;
      if (!flag) {
        result.push({ op: "seq", ops: [reg(SCRATCH), reg(SCRATCH), ...first.test.rest], labels: [] });
      }
      result.push({ op: waitsOnTruth === (seen === 1) ? "beq" : "bne", ops: [reg(SCRATCH), reg(POINTER)], target: back, labels: [] });
    } else if (reading.k === "x") {
      result.push({ op: `b${chosen.conds[0]}`, ops: [reg(1), reg(0)], target: back, labels: [] });
    } else {
      const [mine, theirs] = chosen.conds;
      result.push({ op: `s${mine}`, ops: [reg(seen), reg(SCRATCH), ...first.test.rest], labels: [] });
      result.push({ op: `s${theirs}`, ops: [reg(1 - seen), reg(SCRATCH), ...second.test.rest], labels: [] });
      result.push({ op: chosen.exits ? "beq" : "bne", ops: [indirect(POINTER, [0, 1]), num(0)], target: back, labels: [] });
    }
  });
  if (result.some((inst) => inst.op === "__fail")) {
    return undefined;
  }
  if (flip === pairs.length) {
    result.push({ op: "sub", ops: [reg(POINTER), num(1), reg(POINTER)], labels: [] });
  }
  const entry = --label;
  result[0]?.labels.push(entry);
  result.push({ op: "j", ops: [], target: { label: entry, yieldFirst: false }, labels: [] });
  return result;
};

const halves = (steps: Step[]): [Step[], Step[]][] => {
  const half = Math.ceil(steps.length / 2);
  if (steps.length % 2 === 0) {
    return [[steps.slice(0, half), steps.slice(half)]];
  }
  const repeated = (part: Step[], before: Step | undefined, after: Step | undefined): Step[][] =>
    Array.from({ length: part.length + 1 }, (_, at) => [part[at - 1] ?? before, part[at] ?? after]
      .flatMap((twin) => (twin && !twin.load ? [[...part.slice(0, at), twin, ...part.slice(at)]] : []))).flat();
  const [long, short] = [steps.slice(0, half), steps.slice(half)];
  const [brief, rest] = [steps.slice(0, half - 1), steps.slice(half - 1)];
  return [
    ...repeated(short, long.at(-1), long[0]).map((second): [Step[], Step[]] => [long, second]),
    ...repeated(brief, rest.at(-1), rest[0]).map((first): [Step[], Step[]] => [first, rest]),
  ];
};

export const foldPhases = (code: LInst[]): LInst[] => {
  const steps = readSteps(code.filter((inst) => inst.op !== "__end"));
  if (!steps || steps.length < 4) {
    return code;
  }
  for (const [first, second] of halves(steps)) {
    const pairs = first.map((step, index) => pairUp(step, second[index] ?? step));
    const complete = pairs.flatMap((pair) => (pair ? [pair] : []));
    const folded = complete.length === first.length && first.length === second.length ? fold(complete) : undefined;
    if (folded && folded.length < code.length) {
      return folded;
    }
  }
  return code;
};
