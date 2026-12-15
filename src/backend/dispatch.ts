import { formatOperand, type LInst, type Target } from "./emit";
import { num, reg, type MOperand } from "./mir";

const LINK = 17;
const POINTER = 16;
const HOLDS: Record<string, (a: number, b: number) => boolean> = {
  lt: (a, b) => a < b,
  gt: (a, b) => a > b,
  le: (a, b) => a <= b,
  ge: (a, b) => a >= b,
  eq: (a, b) => a === b,
  ne: (a, b) => a !== b,
};
const COMPARISON = /^([sb])(lt|gt|le|ge|eq|ne)(z?)$/;

type Exit = { from?: number; state: number; residual: LInst[]; pause: boolean };
type Arm = { state: number; insts: LInst[] };
type Tail = { start: number; common: LInst[]; fork?: { op: string; ops: MOperand[] }; arms: Arm[]; exit: number; pause: boolean };
type Region = { state: number; first: number; last: number; tail?: Tail };
type Machine = {
  subject: number;
  start: number;
  preEntry: LInst[];
  prefix: LInst[];
  regions: Map<number, Region>;
  exits: Map<number, Exit>;
  finals: Map<number, Exit[]>;
  incoming: Exit[];
};
type Fixup = { inst: LInst; index: number; state: number };

const clone = (inst: LInst): LInst => ({ ...inst, ops: [...inst.ops], labels: [...inst.labels], ...(inst.target ? { target: { ...inst.target } } : {}) });

const describe = (insts: LInst[]): string => insts.map((inst) => [inst.op, ...inst.ops.map((o) => formatOperand(o, new Map()))].join(" ")).join("\n");

const mentions = (inst: LInst, id: number): boolean =>
  inst.ops.some((o) => (o.k === "r" && o.id === id) || (o.k === "x" && (o.id === id || o.table.includes(id))) || (o.k === "d" && o.text === `dr${id}`));

const literal = (o: MOperand | undefined): number | undefined => (o?.k === "n" ? o.v : undefined);

const isRegister = (o: MOperand | undefined, id: number): boolean => o?.k === "r" && o.id === id;

const linking = (inst: LInst): boolean => inst.op === "jal" || inst.op === "jr" || /^b.*al$/.test(inst.op) || /^br/.test(inst.op);

const stateBranch = (inst: LInst, subject: number): { cond: string; bound: number } | undefined => {
  const match = COMPARISON.exec(inst.op);
  const [tested, bound] = inst.ops;
  const value = match?.[3] ? 0 : literal(bound);
  if (match?.[1] !== "b" || !inst.target || inst.target.yieldFirst || !isRegister(tested, subject) || value === undefined || inst.ops.length !== (match[3] ? 1 : 2)) {
    return undefined;
  }
  return { cond: match[2] ?? "", bound: value };
};

const readTail = (code: LInst[], subject: number, state: number, from: number, to: number): Tail | undefined => {
  const common: LInst[] = [];
  let fork: Tail["fork"];
  let arms: Arm[] = [{ state, insts: [] }];
  const place = (inst: LInst, arm: Arm): void => {
    (fork ? arm.insts : common).push(inst);
  };
  for (let n = from; n < to; ++n) {
    const inst = code[n];
    if (!inst || inst.target) {
      return undefined;
    }
    if (!mentions(inst, subject)) {
      if (fork) {
        arms.forEach((arm) => arm.insts.push(clone({ ...inst, labels: [] })));
      } else {
        common.push(clone({ ...inst, labels: [] }));
      }
      continue;
    }
    const [written, a, b, c] = inst.ops;
    const value = literal(a);
    const match = COMPARISON.exec(inst.op);
    const free = (operands: (MOperand | undefined)[]): boolean => operands.every((o) => o !== undefined && !mentions({ op: "", ops: [o], labels: [] }, subject));
    if (inst.op === "move" && isRegister(written, subject) && value !== undefined && inst.ops.length === 2) {
      arms.forEach((arm) => {
        arm.state = value;
      });
    } else if (match?.[1] === "s" && isRegister(written, subject) && !fork && arms.length === 1 && free(inst.ops.slice(1)) && inst.ops.length === (match[3] ? 2 : 3)) {
      fork = { op: `b${match[2]}${match[3]}`, ops: inst.ops.slice(1) };
      arms = [{ state: 1, insts: [] }, { state: 0, insts: [] }];
    } else if (inst.op === "select" && written?.k === "r" && written.id !== subject && isRegister(a, subject) && free([b, c]) && inst.ops.length === 4
      && (b?.k === "r" || b?.k === "n") && (c?.k === "r" || c?.k === "n")) {
      arms.forEach((arm) => {
        const chosen = arm.state !== 0 ? b : c;
        if (!isRegister(chosen, written.id)) {
          place({ op: "move", ops: [written, chosen], labels: [] }, arm);
        }
      });
    } else {
      return undefined;
    }
  }
  return { start: from, common, fork, arms, exit: to, pause: false };
};

const readMachine = (code: LInst[]): Machine | undefined => {
  const positions = new Map(code.flatMap((inst, n) => inst.labels.map((label) => [label, n] as const)));
  const targetOf = (inst: LInst): number | undefined => (inst.target ? positions.get(inst.target.label) : undefined);
  if (code.some((inst) => mentions(inst, LINK) || linking(inst) || (inst.target && targetOf(inst) === undefined) || ((inst.op === "j" || inst.op.startsWith("b")) && !inst.target))) {
    return undefined;
  }
  const head = code.findIndex((inst) => !(inst.op === "move" && inst.ops.length === 2 && inst.ops[0]?.k === "r" && literal(inst.ops[1]) !== undefined));
  const branch = code.findIndex((inst, n) => n >= head && !!inst.target);
  const dispatch = code[branch];
  const subject = dispatch?.ops[0];
  if (head < 0 || branch <= head || !dispatch || subject?.k !== "r" || subject.id === POINTER || subject.id === LINK || !stateBranch(dispatch, subject.id)) {
    return undefined;
  }
  const entry = code.slice(0, head);
  const setters = entry.filter((inst) => isRegister(inst.ops[0], subject.id));
  const start = literal(setters[0]?.ops[1]);
  const written = entry.map((inst) => (inst.ops[0]?.k === "r" ? inst.ops[0].id : -1));
  if (setters.length !== 1 || start === undefined || new Set(written).size !== written.length || written.some((id) => id === POINTER || id === LINK)) {
    return undefined;
  }
  const setter = entry.findIndex((inst) => setters.includes(inst));
  const sources = new Map<number, number[]>();
  code.forEach((inst, n) => {
    const target = targetOf(inst);
    if (target !== undefined) {
      sources.set(target, [...(sources.get(target) ?? []), n]);
    }
  });
  const referrers = (n: number): number[] => sources.get(n) ?? [];
  const prefix = code.slice(head, branch);
  const compares = (inst: LInst): boolean => {
    const [, a, b] = inst.ops;
    if (inst.op === "seqz" || inst.op === "snez") {
      return inst.ops.length === 2 && isRegister(a, subject.id) && !isRegister(inst.ops[0], subject.id);
    }
    return (inst.op === "seq" || inst.op === "sne") && inst.ops.length === 3 && !isRegister(inst.ops[0], subject.id)
      && ((isRegister(a, subject.id) && literal(b) !== undefined) || (isRegister(b, subject.id) && literal(a) !== undefined));
  };
  if (prefix.some((inst, n) => (mentions(inst, subject.id) && !compares(inst)) || (n > 0 && referrers(head + n).length > 0))) {
    return undefined;
  }
  const states = new Set([start]);
  for (const inst of code.slice(branch)) {
    const [target, value] = inst.ops;
    if (isRegister(target, subject.id) && inst.op === "move" && literal(value) !== undefined) {
      states.add(literal(value) ?? NaN);
    } else if (isRegister(target, subject.id) && COMPARISON.exec(inst.op)?.[1] === "s") {
      states.add(0).add(1);
    }
  }
  const dispatchers = new Set<number>();
  const entries = new Map<number, number>();
  for (const state of states) {
    let at = branch;
    for (let guard = 0; guard < code.length; ++guard) {
      const inst = code[at];
      const tested = inst ? stateBranch(inst, subject.id) : undefined;
      if (!inst || !tested) {
        break;
      }
      dispatchers.add(at);
      at = (HOLDS[tested.cond]?.(state, tested.bound) ?? false) ? (targetOf(inst) ?? -1) : at + 1;
    }
    if (at <= branch || dispatchers.has(at) || [...entries.values()].includes(at)) {
      return undefined;
    }
    entries.set(state, at);
  }
  const bounds = [...dispatchers, ...entries.values(), code.length].sort((a, b) => a - b);
  const regions = new Map<number, Region>();
  const owner = new Map<number, number>();
  for (const [state, first] of entries) {
    const last = (bounds.find((bound) => bound > first) ?? code.length) - 1;
    for (let n = first; n <= last; ++n) {
      owner.set(n, state);
    }
    regions.set(state, { state, first, last });
  }
  for (let n = branch; n < code.length; ++n) {
    const inst = code[n];
    if (!inst || (!dispatchers.has(n) && !owner.has(n))) {
      return undefined;
    }
    const target = targetOf(inst);
    if (dispatchers.has(n) && target !== undefined && !dispatchers.has(target) && ![...entries.values()].includes(target)) {
      return undefined;
    }
    if (referrers(n).some((from) => owner.get(from) !== owner.get(n) && !(dispatchers.has(from) && [...entries.values()].includes(n)))) {
      return undefined;
    }
    if (!dispatchers.has(n) && mentions(inst, subject.id) && stateBranch(inst, subject.id)) {
      return undefined;
    }
  }
  const exits = new Map<number, Exit>();
  const finals = new Map<number, Exit[]>();
  const incoming: Exit[] = [];
  const preEntry = entry.filter((_, n) => n !== setter);
  const leave = (from: number, state: number, insts: LInst[], target: number, pause: boolean): Exit => {
    const exit = {
      from,
      state: target <= setter ? start : state,
      residual: [...insts, ...entry.flatMap((inst, n) => (n >= target && n !== setter ? [clone({ ...inst, labels: [] })] : []))],
      pause,
    };
    incoming.push(exit);
    return exit;
  };
  for (const region of regions.values()) {
    const last = code[region.last];
    const lastTarget = last ? targetOf(last) : undefined;
    if (last?.op !== "j" || lastTarget === undefined) {
      return undefined;
    }
    const inside = (n: number): boolean => n >= region.first && n <= region.last;
    const touching = code.slice(region.first, region.last + 1).findIndex((inst) => mentions(inst, subject.id));
    const from = touching < 0 ? region.last : region.first + touching;
    if (touching >= 0 && (lastTarget > head || code.slice(from + 1, region.last + 1).some((_, n) => referrers(from + 1 + n).length > 0))) {
      return undefined;
    }
    for (let n = region.first; n < from; ++n) {
      const inst = code[n];
      const target = inst ? targetOf(inst) : undefined;
      if (!inst || target === undefined) {
        continue;
      }
      if (target <= head) {
        exits.set(n, leave(region.state, region.state, [], target, inst.target?.yieldFirst ?? false));
      } else if (!inside(target)) {
        return undefined;
      }
    }
    if (touching < 0) {
      if (lastTarget <= head) {
        finals.set(region.state, [leave(region.state, region.state, [], lastTarget, last.target?.yieldFirst ?? false)]);
      } else if (!inside(lastTarget)) {
        return undefined;
      }
      continue;
    }
    const tail = readTail(code, subject.id, region.state, from, region.last);
    if (!tail) {
      return undefined;
    }
    const pause = last.target?.yieldFirst ?? false;
    region.tail = { ...tail, pause };
    finals.set(region.state, tail.arms.map((arm) => leave(region.state, arm.state, arm.insts, lastTarget, pause)));
  }
  if (incoming.some((exit) => !regions.has(exit.state))) {
    return undefined;
  }
  incoming.push({ state: start, residual: preEntry.map((inst) => clone({ ...inst, labels: [] })), pause: false });
  return { subject: subject.id, start, preEntry, prefix, regions, exits, finals, incoming };
};

const layout = (code: LInst[], machine: Machine, order: number[]): LInst[] | undefined => {
  const { subject, start, preEntry, prefix, regions, exits, finals, incoming } = machine;
  let label = Math.min(-3_000_000, ...code.flatMap((inst) => inst.labels)) - 1;
  const fresh = (): number => --label;
  const [prefixLabel, primeLabel] = [fresh(), fresh()];
  const links = new Map(order.map((state) => [state, fresh()]));
  const returns = new Map(order.map((state) => [state, fresh()]));
  const owners = new Map<LInst, number>();
  const fixups: Fixup[] = [];
  const entered = describe(preEntry);
  const primed = new Set(order.filter((state) => preEntry.length > 0 && incoming.every((exit) => exit.state !== state || exit.from === state || describe(exit.residual) === entered)));
  const route = (exit: Exit, current: number | undefined): { prelude: LInst[]; target: Target } => {
    if (exit.state === current) {
      if (exit.residual.length === 0) {
        return { prelude: [], target: { label: prefixLabel, yieldFirst: exit.pause } };
      }
      const prime = preEntry.length > 0 && describe(exit.residual) === entered;
      return { prelude: prime ? [] : exit.residual.map(clone), target: { label: prime ? primeLabel : prefixLabel, yieldFirst: exit.pause } };
    }
    return { prelude: primed.has(exit.state) ? [] : exit.residual.map(clone), target: { label: links.get(exit.state) ?? 0, yieldFirst: exit.pause } };
  };
  const out: LInst[] = [];
  const push = (inst: LInst, state: number | undefined): void => {
    out.push(inst);
    if (state !== undefined) {
      owners.set(inst, state);
    }
  };
  if (!primed.has(start)) {
    preEntry.forEach((inst) => push(clone({ ...inst, labels: [] }), undefined));
  }
  for (const state of order) {
    const region = regions.get(state);
    if (!region) {
      return undefined;
    }
    const outline: LInst[] = [];
    const jumpTo = (inst: LInst, exit: Exit): void => {
      const { prelude, target } = route(exit, state);
      if (prelude.length === 0) {
        push({ ...inst, target }, state);
        return;
      }
      if (inst.op === "j") {
        prelude.forEach((move, n) => push({ ...move, labels: n === 0 ? inst.labels : [] }, state));
        push({ op: "j", ops: [], target, labels: [] }, state);
        return;
      }
      const away = fresh();
      push({ ...inst, target: { label: away, yieldFirst: false } }, state);
      outline.push(...prelude.map((move, n) => ({ ...move, labels: n === 0 ? [away] : [] })), { op: "j", ops: [], target, labels: [] });
    };
    push({ op: "jal", ops: [], target: { label: primed.has(state) ? primeLabel : prefixLabel, yieldFirst: false }, labels: [links.get(state) ?? 0] }, state);
    const begin = out.length;
    const end = region.tail ? region.tail.start : region.last + 1;
    const [final] = region.tail ? [] : finals.get(state) ?? [];
    for (let n = region.first; n < end; ++n) {
      const source = code[n];
      if (!source) {
        return undefined;
      }
      const inst = clone(source);
      const exit = exits.get(n);
      if (exit) {
        jumpTo(inst, exit);
      } else if (n === region.last && final) {
        jumpTo(inst, final);
      } else {
        push(inst, state);
      }
    }
    const tail = region.tail;
    const arms = finals.get(state) ?? [];
    if (tail) {
      const opening = out.length;
      tail.common.forEach((inst) => push(clone(inst), state));
      const [taken, fallen] = tail.fork ? arms : [undefined, arms[0]];
      if (tail.fork && taken) {
        jumpTo({ op: tail.fork.op, ops: [...tail.fork.ops], labels: [] }, taken);
      }
      if (!fallen) {
        return undefined;
      }
      jumpTo({ op: "j", ops: [], labels: [] }, fallen);
      out[opening]?.labels.push(...(code[tail.start]?.labels ?? []));
    }
    out[begin]?.labels.push(returns.get(state) ?? 0);
    outline.forEach((inst) => push(inst, state));
  }
  if (out.some((inst) => inst.target?.label === primeLabel)) {
    preEntry.forEach((inst, n) => push(clone({ ...inst, labels: n === 0 ? [primeLabel] : [] }), undefined));
  }
  prefix.forEach((source, n) => {
    const inst = clone({ ...source, labels: n === 0 ? [...source.labels, prefixLabel] : source.labels });
    const position = inst.ops.findIndex((o, index) => index > 0 && isRegister(o, subject));
    if (position > 0) {
      const zero = inst.op.endsWith("z");
      const compared = zero ? 0 : literal(inst.ops[position === 1 ? 2 : 1]) ?? NaN;
      inst.op = zero ? inst.op.slice(0, -1) : inst.op;
      inst.ops = [inst.ops[0] ?? reg(0), reg(LINK), num(NaN)];
      if (!regions.has(compared)) {
        return;
      }
      fixups.push({ inst, index: 2, state: compared });
    }
    push(inst, undefined);
  });
  if (fixups.length !== prefix.filter((inst) => mentions(inst, subject)).length) {
    return undefined;
  }
  push({ op: "j", ops: [reg(LINK)], labels: [] }, undefined);
  const references = (target: number): number => out.filter((inst) => inst.target?.label === target).length;
  for (let n = 0; n + 2 < out.length; ++n) {
    const [conditional, jump, link] = [out[n], out[n + 1], out[n + 2]];
    const owner = conditional ? owners.get(conditional) : undefined;
    const linked = [...links].find(([, target]) => link?.labels.includes(target));
    if (!conditional?.target || !jump?.target || !link?.target || owner === undefined || !linked || !COMPARISON.test(conditional.op) || conditional.op.startsWith("s")
      || jump.op !== "j" || jump.ops.length > 0 || jump.labels.some((l) => references(l) > 0) || link.op !== "jal" || link.target.yieldFirst
      || link.labels.length !== 1 || conditional.target.label !== linked[1] || references(linked[1]) !== 1 || owners.get(jump) !== owner) {
      continue;
    }
    const merged = fresh();
    conditional.op = `${conditional.op}al`;
    conditional.target = { label: link.target.label, yieldFirst: conditional.target.yieldFirst };
    const test: LInst = { op: "beq", ops: [reg(LINK), num(NaN)], target: jump.target, labels: [merged] };
    fixups.push({ inst: test, index: 1, state: owner });
    out.splice(n + 1, 2, test);
    owners.set(test, owner);
    returns.set(linked[0], merged);
  }
  for (let n = out.length - 2; n >= 0; --n) {
    const [jump, next] = [out[n], out[n + 1]];
    if (jump?.op === "j" && jump.ops.length === 0 && jump.target && !jump.target.yieldFirst && next?.labels.includes(jump.target.label)) {
      next.labels.push(...jump.labels);
      out.splice(n, 1);
    }
  }
  const positions = new Map(out.flatMap((inst, n) => inst.labels.map((l) => [l, n] as const)));
  if (out.some((inst) => inst.target && (positions.get(inst.target.label) === undefined || (inst.target.yieldFirst && positions.get(inst.target.label) === 0)))) {
    return undefined;
  }
  for (const { inst, index, state } of fixups) {
    const line = positions.get(returns.get(state) ?? 0);
    if (line === undefined) {
      return undefined;
    }
    inst.ops[index] = num(line);
  }
  return out;
};

const orders = (states: number[]): number[][] =>
  states.length <= 1 ? [states] : states.flatMap((state) => orders(states.filter((other) => other !== state)).map((rest) => [state, ...rest]));

export const linkDispatch = (input: LInst[]): LInst[] | undefined => {
  const end = input.at(-1);
  const code = end?.op === "__end" && !input.some((inst) => inst.target && end.labels.includes(inst.target.label)) ? input.slice(0, -1) : input;
  if (code.some((inst) => inst.op === "__end") || code.length > 128) {
    return undefined;
  }
  const machine = readMachine(code);
  if (!machine || machine.regions.size > 4) {
    return undefined;
  }
  const rest = [...machine.regions.keys()].filter((state) => state !== machine.start);
  return orders(rest).map((order) => layout(code, machine, [machine.start, ...order]))
    .reduce<LInst[] | undefined>((best, candidate) => (candidate && (!best || candidate.length < best.length) ? candidate : best), undefined);
};
