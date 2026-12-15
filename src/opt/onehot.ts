import { pureOps } from "../ic10/semantics";
import { instUses, konst, termEdges, termUses, vref, type Block, type Edge, type Func, type Inst, type Operand } from "../ir/ir";
import { nanFreeVars } from "./ranges";

const MAX_STATES = 4;

export type Web = { members: Set<number>; values: Set<number>; start?: number };

export const websOf = (func: Func): Web[] => {
  const parent = new Map<number, number>();
  const find = (id: number): number => {
    const up = parent.get(id) ?? id;
    if (up === id) {
      return id;
    }
    const root = find(up);
    parent.set(id, root);
    return root;
  };
  const joined = new Set<number>();
  const join = (a: number, b: number): void => {
    joined.add(a).add(b);
    parent.set(find(a), find(b));
  };
  const constants: [number, number][] = [];
  const starts: [number, number][] = [];
  for (const block of func.blocks.values()) {
    for (const edge of termEdges(block.term)) {
      const target = func.block(edge.block);
      target.params.forEach((param, n) => {
        const arg = edge.args[n];
        if (arg?.k === "v") {
          join(param, arg.id);
        } else if (arg) {
          constants.push([param, arg.v]);
          if (block.id === func.entry) {
            starts.push([param, arg.v]);
          }
        }
      });
    }
    for (const inst of block.insts) {
      if (inst.k === "op" && inst.op === "select") {
        for (const arm of inst.args.slice(1)) {
          if (arm.k === "v") {
            join(inst.dst, arm.id);
          } else {
            constants.push([inst.dst, arm.v]);
          }
        }
      }
    }
  }
  const webs = new Map<number, Web>();
  const web = (id: number): Web => {
    const root = find(id);
    const existing = webs.get(root) ?? { members: new Set<number>(), values: new Set<number>() };
    webs.set(root, existing);
    return existing;
  };
  for (const block of func.blocks.values()) {
    for (const id of [...block.params, ...block.insts.flatMap((inst) => (inst.k === "op" && inst.op === "select" ? [inst.dst] : []))]) {
      web(id).members.add(id);
    }
  }
  for (const id of joined) {
    web(id).members.add(id);
  }
  for (const [id, value] of constants) {
    web(id).values.add(value);
  }
  for (const [id, value] of starts) {
    web(id).start = value;
  }
  return [...webs.values()];
};

export const splittable = (func: Func, { members, values, start }: Web): boolean => {
  if (values.size < 3 || values.size > MAX_STATES || start === undefined || [...values].some((v) => !Number.isInteger(v))) {
    return false;
  }
  const inside = (o: Operand): boolean => o.k === "v" && members.has(o.id);
  const chosen = new Set([...func.blocks.values()].flatMap((block) => [...block.params, ...block.insts.flatMap((inst) => (inst.k === "op" && inst.op === "select" ? [inst.dst] : []))]));
  if ([...members].some((id) => !chosen.has(id))) {
    return false;
  }
  let params = 0;
  for (const block of func.blocks.values()) {
    params += block.params.filter((p) => members.has(p)).length;
    for (const inst of block.insts) {
      if ("dst" in inst && members.has(inst.dst) && !(inst.k === "op" && inst.op === "select")) {
        return false;
      }
      const used = instUses(inst).filter(inside);
      if (used.length === 0) {
        continue;
      }
      const compares = inst.k === "op" && (inst.op === "seq" || inst.op === "sne") && used.length === 1 && inst.args.some((o) => o.k === "c");
      const chooses = inst.k === "op" && inst.op === "select" && members.has(inst.dst) && !inside(inst.args[0] ?? konst(0));
      if (!compares && !chooses) {
        return false;
      }
    }
    if (termUses(block.term).some(inside)) {
      const passed = termEdges(block.term).flatMap((edge) => edge.args.map((arg, n) => [arg, func.block(edge.block).params[n]] as const));
      const carried = passed.filter(([arg]) => inside(arg)).every(([, param]) => param !== undefined && members.has(param));
      if (!carried || (block.term.k === "branch" && inside(block.term.cond))) {
        return false;
      }
    }
  }
  return params > 0;
};

const split = (func: Func, { members, values, start }: Web): { states: number[]; flags: Map<number, number[]> } => {
  const states = [...values].filter((v) => v !== start).sort((a, b) => a - b);
  const flags = new Map([...members].map((id) => [id, states.map(() => func.newVar())] as const));
  const flag = (o: Operand, n: number): Operand => (o.k === "c" ? konst(o.v === states[n] ? 1 : 0) : vref(flags.get(o.id)?.[n] ?? o.id));
  for (const block of func.blocks.values()) {
    for (const edge of termEdges(block.term)) {
      const target = func.block(edge.block);
      edge.args = edge.args.flatMap((arg, n) => (members.has(target.params[n] ?? -1) ? states.map((_, k) => flag(arg, k)) : [arg]));
    }
  }
  for (const block of func.blocks.values()) {
    block.params = block.params.flatMap((p) => flags.get(p) ?? [p]);
    block.insts = block.insts.flatMap((inst): Inst[] => {
      if (inst.k !== "op") {
        return [inst];
      }
      const [first, second, third] = inst.args;
      if (inst.op === "select" && members.has(inst.dst) && first && second && third) {
        return states.map((_, k): Inst => ({ k: "op", op: "select", dst: flags.get(inst.dst)?.[k] ?? inst.dst, args: [first, flag(second, k), flag(third, k)] }));
      }
      const subject = inst.args.find((o) => o.k === "v" && members.has(o.id));
      const value = inst.args.find((o) => o.k === "c");
      if (!subject || subject.k !== "v" || value?.k !== "c" || (inst.op !== "seq" && inst.op !== "sne")) {
        return [inst];
      }
      const own = flags.get(subject.id) ?? [];
      const index = states.indexOf(value.v);
      const equal = inst.op === "seq";
      if (index >= 0) {
        return [{ k: "op", op: equal ? "move" : "seqz", dst: inst.dst, args: [vref(own[index] ?? subject.id)] }];
      }
      if (value.v !== start) {
        return [{ k: "op", op: "move", dst: inst.dst, args: [konst(equal ? 0 : 1)] }];
      }
      const joins: Inst[] = [];
      let last = own[0] ?? subject.id;
      for (const id of own.slice(1)) {
        const dst = func.newVar();
        joins.push({ k: "op", op: "or", dst, args: [vref(last), vref(id)] });
        last = dst;
      }
      return [...joins, { k: "op", op: equal ? "seqz" : "move", dst: inst.dst, args: [vref(last)] }];
    });
  }
  return { states, flags };
};

type Tree = { leaf: number } | { test: number; yes: Tree; no: Tree };
export type Spoke = { state: number; op: string; reading: number; enter: number; leave: number };
type Hub = { header: Block; latch: Block; spokes: [Spoke, Spoke] };

const COMPLEMENT: Record<string, string> = { slt: "sge", sgt: "sle" };

const decide = (func: Func, param: number, header: Block, latch: Block, state: number): Tree | undefined => {
  const walk = (block: Block, known: Map<number, Operand>, depth: number): Tree | undefined => {
    const env = new Map(known);
    const resolve = (o: Operand): Operand => (o.k === "v" ? env.get(o.id) ?? o : o);
    const truth = (o: Operand): boolean => o.k === "c" || [...func.blocks.values()].some((b) => b.insts.some((i) => i.k === "op" && i.dst === o.id && !!pureOps[i.op]?.boolResult));
    for (const inst of block.insts) {
      if (inst.k !== "op") {
        if (block !== header) {
          return undefined;
        }
        continue;
      }
      const args = inst.args.map(resolve);
      const [a, b, c] = args;
      const fixed = args.flatMap((o) => (o.k === "c" ? [o.v] : []));
      const op = pureOps[inst.op];
      if (op && fixed.length === args.length) {
        env.set(inst.dst, konst(op.eval(fixed)));
      } else if ((inst.op === "and" || inst.op === "or") && a && b && fixed.length === 1 && args.every(truth)) {
        const [value] = fixed;
        const other = a.k === "c" ? b : a;
        env.set(inst.dst, inst.op === "and" ? (value ? other : konst(0)) : value ? konst(1) : other);
      } else if (inst.op === "select" && a?.k === "c" && b && c) {
        env.set(inst.dst, a.v !== 0 ? b : c);
      }
    }
    const through = (edge: Edge): Tree | undefined => {
      if (edge.block === latch.id) {
        const [arg] = edge.args.map(resolve);
        return arg?.k === "c" ? { leaf: arg.v } : undefined;
      }
      const target = func.block(edge.block);
      return depth > 0 && target.params.length === 0 && target !== header ? walk(target, env, depth - 1) : undefined;
    };
    if (block.term.k === "jump") {
      return through(block.term.edge);
    }
    if (block.term.k !== "branch") {
      return undefined;
    }
    const cond = resolve(block.term.cond);
    if (cond.k === "c") {
      return through(cond.v !== 0 ? block.term.then : block.term.else);
    }
    const [yes, no] = [through(block.term.then), through(block.term.else)];
    return yes && no ? { test: cond.id, yes, no } : undefined;
  };
  return walk(header, new Map([[param, konst(state)]]), 12);
};

export const hubOf = (func: Func, { members, values, start }: Web): Hub | undefined => {
  const blocks = [...func.blocks.values()];
  const carriers = blocks.filter((block) => block.params.some((p) => members.has(p)));
  const latch = carriers.find((block) => block.insts.some((inst) => inst.k === "yield"));
  const header = carriers.find((block) => block !== latch);
  const [param] = header?.params ?? [];
  if (!header || !latch || carriers.length !== 2 || values.size !== 3 || start === undefined || header.params.length !== 1 || latch.params.length !== 1 || param === undefined) {
    return undefined;
  }
  const comparison = (id: number): { op: string; reading: number; bound: number } | undefined => {
    const def = blocks.flatMap((block) => block.insts).find((inst) => inst.k === "op" && inst.dst === id);
    const [reading, bound] = def?.k === "op" ? def.args : [];
    return def?.k === "op" && reading?.k === "v" && bound?.k === "c" ? { op: def.op, reading: reading.id, bound: bound.v } : undefined;
  };
  const idle = decide(func, param, header, latch, start);
  const entries: { state: number; test: number }[] = [];
  for (let tree = idle; tree && "test" in tree; tree = tree.no) {
    if (!("leaf" in tree.yes)) {
      return undefined;
    }
    entries.push({ state: tree.yes.leaf, test: tree.test });
    if ("leaf" in tree.no && tree.no.leaf !== start) {
      return undefined;
    }
  }
  const nanFree = nanFreeVars(func);
  const spokes = entries.flatMap(({ state, test }): Spoke[] => {
    const stay = decide(func, param, header, latch, state);
    const enter = comparison(test);
    const leave = stay && "test" in stay && "leaf" in stay.yes && "leaf" in stay.no && stay.yes.leaf === start && stay.no.leaf === state ? comparison(stay.test) : undefined;
    const usable = enter && leave && state !== start && COMPLEMENT[enter.op] === leave.op && enter.reading === leave.reading && nanFree.has(enter.reading);
    return usable ? [{ state, op: enter.op, reading: enter.reading, enter: enter.bound, leave: leave.bound }] : [];
  });
  const [first, second] = spokes;
  if (!idle || !first || !second || spokes.length !== 2 || entries.length !== 2 || first.state === second.state || first.reading !== second.reading || first.op === second.op) {
    return undefined;
  }
  const [below, above] = first.op === "slt" ? [first, second] : [second, first];
  const inner = new Set(blocks.filter((block) => block !== header && block !== latch && block.id !== func.entry));
  const local = new Set([...inner].flatMap((block) => block.insts.flatMap((inst) => ("dst" in inst ? [inst.dst] : []))));
  const escapes = [header, latch].some((block) => [...block.insts.flatMap(instUses), ...termUses(block.term)].some((o) => o.k === "v" && local.has(o.id)));
  const pure = [...inner].every((block) => block.insts.every((inst) => inst.k === "op" && !!pureOps[inst.op]));
  return below.enter <= above.enter && pure && !escapes ? { header, latch, spokes: [first, second] } : undefined;
};

const holdBetween = (func: Func, web: Web): boolean => {
  const hub = hubOf(func, web);
  if (!hub) {
    return false;
  }
  const { states, flags } = split(func, web);
  const own = hub.header.params;
  const block = func.newBlock();
  const next = states.map((state, n): number => {
    const spoke = hub.spokes.find((candidate) => candidate.state === state);
    const [self, other] = [own[n], own[1 - n]];
    if (!spoke || self === undefined || other === undefined) {
      throw new Error("a split state lost its flag");
    }
    const [bound, masked, dst] = [func.newVar(), func.newVar(), func.newVar()];
    block.insts.push(
      { k: "op", op: "select", dst: bound, args: [vref(self), konst(spoke.leave), konst(spoke.enter)] },
      { k: "op", op: "select", dst: masked, args: [vref(other), vref(spoke.reading), vref(bound)] },
      { k: "op", op: spoke.op, dst, args: [vref(spoke.reading), vref(masked)] },
    );
    return dst;
  });
  block.term = { k: "jump", edge: { block: hub.latch.id, args: next.map(vref) } };
  hub.header.term = { k: "jump", edge: { block: block.id, args: [] } };
  return flags.size > 0;
};

export const splitStates = (func: Func): boolean =>
  websOf(func).filter((web) => splittable(func, web)).map((web) => holdBetween(func, web)).some(Boolean);
