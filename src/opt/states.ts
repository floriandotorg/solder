import { PICK, pureOps } from "../ic10/semantics";
import { instUses, konst, termEdges, termUses, useCounts, vref, type Block, type Edge, type Func, type Inst, type Operand } from "../ir/ir";
import { eliminateDeadCode } from "./dce";
import { booleanVars } from "./fold";
import { simplifyCfg } from "./simplify";

const MAX_STATES = 8;
const MAX_OUTCOMES = 32;
const RAISING = new Set(["and", "or", "xor", "nor", "not", "srl", "sra", "sll", "sla", "rol", "ror", "ext"]);

class Mismatch extends Error {}

const reject = (): never => {
  throw new Mismatch();
};

type Node = { key: string } & ({ k: "c"; v: number } | { k: "v"; id: number } | { k: "op"; op: string; args: Node[] });

type Tree<L> = { k: "leaf"; value: L } | { k: "fork"; cond: Node; then: Tree<L>; else: Tree<L> };

type Path = Tree<{ block: number; args: Node[]; arms: number[] }>;

type Decision = Tree<{ next: number; args: Node[] }>;

type Machine = { join: Block; position: number; arms: Set<number>; decisions: Map<number, Decision> };

const pureInst = (inst: Inst): inst is Extract<Inst, { k: "op" }> => inst.k === "op" && !!pureOps[inst.op];

const expressions = (bools: Set<number>) => {
  const interned = new Map<string, Node>();
  const intern = (node: Node): Node => {
    const known = interned.get(node.key);
    if (known) {
      return known;
    }
    interned.set(node.key, node);
    return node;
  };
  const constant = (v: number): Node => intern({ k: "c", v, key: `#${Object.is(v, -0) ? "-0" : v}` });
  const variable = (id: number): Node => intern({ k: "v", id, key: `%${id}` });
  const apply = (op: string, args: Node[]): Node => {
    const pure = pureOps[op];
    if (!pure) {
      return reject();
    }
    if (args.every((a) => a.k === "c")) {
      try {
        return constant(pure.eval(args.map((a) => (a.k === "c" ? a.v : NaN))));
      } catch {
        return reject();
      }
    }
    const [first, second, third] = args;
    if (op === "select" && first && second && third) {
      if (first.k === "c") {
        return first.v !== 0 ? second : third;
      }
      if (second === third) {
        return second;
      }
    }
    const keys = args.map((a) => a.key);
    return intern({ k: "op", op, args, key: `${op}(${(pure.commutative ? [...keys].sort() : keys).join(",")})` });
  };
  const isBool = (node: Node): boolean => {
    if (node.k === "c") {
      return Object.is(node.v, 0) || node.v === 1;
    }
    if (node.k === "v") {
      return bools.has(node.id);
    }
    if (pureOps[node.op]?.boolResult) {
      return true;
    }
    if (["and", "or", "xor", "min", "max", "mul"].includes(node.op)) {
      return node.args.every(isBool);
    }
    return node.op === "select" ? node.args.slice(1).every(isBool) : node.op === "move" && node.args.every(isBool);
  };
  const condition = (node: Node, truthy = true): { node: Node; truthy: boolean } => {
    const [inner] = node.k === "op" && (node.op === "seqz" || node.op === "snez") ? node.args : [];
    return inner && node.k === "op" ? condition(inner, node.op === "snez" ? truthy : !truthy) : { node, truthy };
  };
  const decide = (node: Node, known: Node, truthy: boolean): Node => {
    const seen = new Map<Node, Node>();
    const visit = (current: Node): Node => {
      if (current === known) {
        return isBool(known) ? constant(truthy ? 1 : 0) : known;
      }
      if (current.k !== "op") {
        return current;
      }
      const cached = seen.get(current);
      if (cached) {
        return cached;
      }
      const [subject, whenSet, whenClear] = current.args;
      let result: Node;
      if (subject === known && current.op === "select" && whenSet && whenClear) {
        result = visit(truthy ? whenSet : whenClear);
      } else if (subject === known && (current.op === "seqz" || current.op === "snez")) {
        result = constant((current.op === "snez") === truthy ? 1 : 0);
      } else {
        const args = current.args.map(visit);
        result = args.every((a, n) => a === current.args[n]) ? current : apply(current.op, args);
      }
      seen.set(current, result);
      return result;
    };
    return visit(node);
  };
  const firstFlag = (node: Node): Node | undefined => {
    if (node.k === "c") {
      return undefined;
    }
    if (isBool(node)) {
      return node;
    }
    return node.k === "op" ? node.args.map(firstFlag).find((found) => found !== undefined) : undefined;
  };
  const mentions = (node: Node, id: number): boolean => (node.k === "v" ? node.id === id : node.k === "op" && node.args.some((a) => mentions(a, id)));
  return { constant, variable, apply, isBool, condition, decide, firstFlag, mentions };
};

type Expressions = ReturnType<typeof expressions>;

const leavesOf = <L>(tree: Tree<L>): L[] => (tree.k === "leaf" ? [tree.value] : [...leavesOf(tree.then), ...leavesOf(tree.else)]);

const explore = (func: Func, header: Block, stateParam: number, state: number, e: Expressions): Path => {
  let outcomes = 0;
  const value = (o: Operand, env: Map<number, Node>): Node => (o.k === "c" ? e.constant(o.v) : env.get(o.id) ?? e.variable(o.id));
  const follow = (edge: Edge, env: Map<number, Node>, arms: number[]): Path => {
    const args = edge.args.map((a) => value(a, env));
    const target = func.block(edge.block);
    if (target === header || !target.insts.every(pureInst)) {
      if (++outcomes > MAX_OUTCOMES) {
        return reject();
      }
      return { k: "leaf", value: { block: target.id, args, arms } };
    }
    if (arms.includes(target.id)) {
      return reject();
    }
    const inner = new Map(env);
    target.params.forEach((p, n) => inner.set(p, args[n] ?? reject()));
    return run(target, inner, [...arms, target.id]);
  };
  const run = (block: Block, env: Map<number, Node>, arms: number[]): Path => {
    for (const inst of block.insts) {
      if (pureInst(inst)) {
        env.set(inst.dst, e.apply(inst.op, inst.args.map((a) => value(a, env))));
      }
    }
    const term = block.term;
    if (term.k === "halt") {
      return reject();
    }
    if (term.k === "jump") {
      return follow(term.edge, env, arms);
    }
    const cond = value(term.cond, env);
    if (cond.k === "c") {
      return follow(cond.v !== 0 ? term.then : term.else, env, arms);
    }
    return { k: "fork", cond, then: follow(term.then, env, arms), else: follow(term.else, env, arms) };
  };
  return run(header, new Map([[stateParam, e.constant(state)]]), []);
};

const settle = (path: Path, position: number, e: Expressions): Decision => {
  let outcomes = 0;
  const expand = (args: Node[]): Decision => {
    const next = args[position] ?? reject();
    if (next.k === "c") {
      if (++outcomes > MAX_OUTCOMES) {
        return reject();
      }
      return { k: "leaf", value: { next: next.v, args } };
    }
    const [selector] = next.k === "op" && next.op === "select" ? next.args : [];
    const cond = selector ? e.condition(selector).node : e.firstFlag(next) ?? reject();
    const sides = [true, false].map((truthy) => args.map((a) => e.decide(a, cond, truthy)));
    const [whenSet, whenClear] = sides;
    if (!whenSet || !whenClear || sides.some((side) => side[position] === next)) {
      return reject();
    }
    return { k: "fork", cond, then: expand(whenSet), else: expand(whenClear) };
  };
  const visit = (current: Path, known: [Node, boolean][]): Decision => {
    if (current.k === "leaf") {
      return expand(current.value.args.map((a) => known.reduce((node, [cond, truthy]) => e.decide(node, cond, truthy), a)));
    }
    const { node, truthy } = e.condition(current.cond);
    const [whenSet, whenClear] = truthy ? [current.then, current.else] : [current.else, current.then];
    return { k: "fork", cond: node, then: visit(whenSet, [...known, [node, true]]), else: visit(whenClear, [...known, [node, false]]) };
  };
  return visit(path, []);
};

const recognize = (func: Func, header: Block, stateIndex: number, e: Expressions): Machine => {
  const stateParam = header.params[stateIndex] ?? reject();
  const incoming = [...func.blocks.values()].flatMap((block) => termEdges(block.term).filter((edge) => edge.block === header.id));
  const pending = [...new Set(incoming.flatMap((edge) => {
    const arg = edge.args[stateIndex];
    return arg?.k === "c" ? [arg.v] : [];
  }))];
  const carried = new Set(incoming.flatMap((edge) => {
    const arg = edge.args[stateIndex];
    return arg?.k === "v" ? [arg.id] : [];
  }));
  if (pending.length === 0) {
    return reject();
  }
  const decisions = new Map<number, Decision>();
  const arms = new Set<number>();
  let join: Block | undefined;
  let position = -1;
  while (pending.length > 0) {
    const state = pending.shift() ?? reject();
    if (decisions.has(state)) {
      continue;
    }
    if (!Number.isInteger(state) || state < 0 || state >= MAX_STATES || decisions.size >= MAX_STATES) {
      return reject();
    }
    const path = explore(func, header, stateParam, state, e);
    for (const leaf of leavesOf(path)) {
      join ??= func.block(leaf.block);
      if (leaf.block !== join.id) {
        return reject();
      }
      leaf.arms.forEach((id) => arms.add(id));
    }
    if (!join) {
      return reject();
    }
    if (position < 0) {
      position = join === header ? stateIndex : join.params.findIndex((p) => carried.has(p));
    }
    if (position < 0) {
      return reject();
    }
    const decision = settle(path, position, e);
    decisions.set(state, decision);
    pending.push(...leavesOf(decision).map((leaf) => leaf.next));
  }
  if (!join || arms.has(join.id) || arms.has(header.id)) {
    return reject();
  }
  return { join, position, arms, decisions };
};

const survivors = (func: Func, header: Block, join: Block): Block[] => {
  const seen = new Set<number>([func.entry]);
  const work = [func.entry];
  while (work.length > 0) {
    const block = func.block(work.pop() ?? reject());
    for (const next of block === header ? [join.id] : termEdges(block.term).map((edge) => edge.block)) {
      if (!seen.has(next)) {
        seen.add(next);
        work.push(next);
      }
    }
  }
  return [...seen].map((id) => func.block(id));
};

const rewrite = (func: Func, header: Block, stateIndex: number, machine: Machine, e: Expressions): void => {
  const { join, position, arms, decisions } = machine;
  const stateParam = header.params[stateIndex] ?? reject();
  const count = decisions.size;
  if (count < 2 || [...decisions.keys()].some((state) => state >= count)) {
    return reject();
  }
  const local = new Set([...arms].flatMap((id) => {
    const arm = func.block(id);
    return [...arm.params, ...arm.insts.flatMap((inst) => ("dst" in inst ? [inst.dst] : []))];
  }));
  const readsArm = (block: Block): boolean => [...block.insts.flatMap(instUses), ...termUses(block.term)].some((o) => o.k === "v" && local.has(o.id));
  if ([...func.blocks.values()].some((block) => !arms.has(block.id) && readsArm(block))) {
    return reject();
  }
  const kept = survivors(func, header, join);
  const outside = kept.filter((block) => block !== header);
  if (kept.some((block) => arms.has(block.id)) || !kept.includes(header)) {
    return reject();
  }
  const next = join.params[position] ?? reject();
  const returning: Edge[] = [];
  for (const block of outside) {
    for (const edge of termEdges(block.term)) {
      const arg = edge.args[stateIndex];
      if (edge.block === join.id && join !== header) {
        return reject();
      }
      if (edge.block !== header.id || (arg?.k === "c" && decisions.has(arg.v))) {
        continue;
      }
      if (join === header || arg?.k !== "v" || arg.id !== next) {
        return reject();
      }
      returning.push(edge);
    }
  }
  if (join !== header && returning.length === 0) {
    return reject();
  }
  const uses = useCounts(func);
  const successor = (state: number): number => (state + 1) % count;
  const truth = (node: Node): Node => (e.isBool(node) ? node : e.apply("snez", [node]));
  const advances = (state: number, decision: Decision): Node => {
    if (decision.k === "leaf") {
      return decision.value.next === successor(state) ? e.constant(1) : decision.value.next === state ? e.constant(0) : reject();
    }
    const [whenSet, whenClear] = [advances(state, decision.then), advances(state, decision.else)];
    if (whenSet === whenClear) {
      return whenSet;
    }
    if (whenSet.k === "c" && whenClear.k === "c") {
      return whenSet.v === 1 ? truth(decision.cond) : e.apply("seqz", [decision.cond]);
    }
    if (whenSet.k === "c" && whenSet.v === 1 && e.isBool(decision.cond)) {
      return e.apply("or", [decision.cond, whenClear]);
    }
    if (whenClear.k === "c" && whenClear.v === 0 && e.isBool(decision.cond)) {
      return e.apply("and", [decision.cond, whenSet]);
    }
    return e.apply("select", [decision.cond, whenSet, whenClear]);
  };
  const states = Array.from({ length: count }, (_, state) => {
    const decision = decisions.get(state) ?? reject();
    const leaves = leavesOf(decision);
    const outcome = (advancing: boolean, slot: number): Node | undefined => {
      const values = new Set(leaves.filter((leaf) => (leaf.next !== state) === advancing).map((leaf) => leaf.args[slot] ?? reject()));
      return values.size > 1 ? reject() : [...values][0];
    };
    return { advance: advances(state, decision), leaves, outcome };
  });
  const tainted = (param: number): Set<number> => {
    const reached = new Set([param]);
    for (const inst of header.insts) {
      if (pureInst(inst) && inst.args.some((o) => o.k === "v" && reached.has(o.id))) {
        reached.add(inst.dst);
      }
    }
    return reached;
  };
  const observed = (param: number): boolean => {
    const reached = tainted(param);
    const reads = (operands: Operand[]): boolean => operands.some((o) => o.k === "v" && reached.has(o.id));
    return header.insts.some((inst) => !pureInst(inst) && reads(instUses(inst)))
      || outside.some((block) => block.insts.some((inst) => reads(instUses(inst))) || reads(termUses(block.term)));
  };
  const owned = (index: number): number | undefined => {
    if (join === header) {
      return index;
    }
    const [first] = returning;
    const arg = first?.args[index];
    const slot = arg?.k === "v" ? join.params.indexOf(arg.id) : -1;
    const same = returning.every((edge) => {
      const other = edge.args[index];
      return other?.k === "v" && arg?.k === "v" && other.id === arg.id;
    });
    return slot >= 0 && same && arg?.k === "v" && uses.get(arg.id) === returning.length ? slot : undefined;
  };
  const owners = new Map<number, { param: number; unread: boolean[] }>();
  header.params.forEach((param, index) => {
    const slot = index === stateIndex ? undefined : owned(index);
    if (slot === undefined || slot === position || owners.has(slot)) {
      return;
    }
    const hidden = !observed(param);
    const unread = states.map(({ advance, leaves }, state) => hidden && !e.mentions(advance, param) && leaves.every((leaf) =>
      leaf.args.every((node, other) => (other === slot && leaf.next === state) || !e.mentions(node, param))));
    owners.set(slot, { param, unread });
  });
  const unified = (slot: number, advancing: boolean): Node | undefined => {
    const unread = owners.get(slot)?.unread;
    const required = new Set(states.flatMap(({ outcome }, state) => {
      const node = outcome(advancing, slot);
      return node === undefined || unread?.[advancing ? successor(state) : state] ? [] : [node];
    }));
    return required.size > 1 ? reject() : [...required][0];
  };
  const carriedValues = join.params.map((_, slot) => {
    if (slot === position) {
      return undefined;
    }
    const [moved, stayed] = [unified(slot, true), unified(slot, false)];
    return { moved: moved ?? stayed ?? e.constant(0), stayed: stayed ?? moved ?? e.constant(0) };
  });
  const replaced = (slot: number, advancing: boolean, chosen: Node): boolean => states.some(({ outcome }) => {
    const own = outcome(advancing, slot);
    return own !== undefined && own !== chosen;
  });
  const altered = carriedValues.some((value, slot) => value !== undefined && (replaced(slot, true, value.moved) || replaced(slot, false, value.stayed)));
  const raises = (op: string, args: Node[]): boolean => RAISING.has(op) && !args.every(e.isBool);
  const leaf = (o: Operand): Node => (o.k === "c" ? e.constant(o.v) : e.variable(o.id));
  if (altered && header.insts.some((inst) => pureInst(inst) && raises(inst.op, inst.args.map(leaf)))) {
    return reject();
  }
  const memo = new Map<string, Operand>();
  const generic = new Map<number, Node>();
  const added: Inst[] = [];
  const emit = (op: string, args: Operand[]): Operand => {
    const dst = func.newVar();
    added.push({ k: "op", op, dst, args });
    return vref(dst);
  };
  const materialize = (node: Node): Operand => {
    if (node.k === "c") {
      return konst(node.v);
    }
    if (node.k === "v") {
      return vref(node.id);
    }
    const known = memo.get(node.key);
    if (known) {
      return known;
    }
    if (altered && raises(node.op, node.args)) {
      return reject();
    }
    const result = emit(node.op, node.args.map(materialize));
    memo.set(node.key, result);
    return result;
  };
  for (const inst of header.insts) {
    if (pureInst(inst)) {
      const node = e.apply(inst.op, inst.args.map((o) => (o.k === "v" ? generic.get(o.id) : undefined) ?? leaf(o)));
      generic.set(inst.dst, node);
      if (node.k === "op" && !memo.has(node.key)) {
        memo.set(node.key, vref(inst.dst));
      }
    }
  }
  const table: Operand[] = [];
  for (const { advance } of states) {
    const entry = materialize(advance);
    const distinct = entry.k === "v" && entry.id !== stateParam && !table.some((other) => other.k === "v" && other.id === entry.id);
    table.push(distinct ? entry : emit("move", [entry]));
  }
  const advance = emit(PICK, [vref(stateParam), ...table]);
  const args = carriedValues.map((value) => {
    if (!value) {
      return konst(0);
    }
    const [moved, stayed] = [materialize(value.moved), materialize(value.stayed)];
    return value.moved === value.stayed ? moved : emit("select", [advance, moved, stayed]);
  });
  args[position] = count === 2 ? emit("xor", [vref(stateParam), advance]) : emit("mod", [emit("add", [vref(stateParam), advance]), konst(count)]);
  header.insts.push(...added);
  header.term = { k: "jump", edge: { block: join.id, args } };
};

export const advanceCyclicStates = (func: Func): boolean => {
  let bools: Set<number> | undefined;
  for (const header of func.blocks.values()) {
    if (header.id === func.entry || header.term.k !== "branch") {
      continue;
    }
    for (const stateIndex of header.params.keys()) {
      try {
        bools ??= booleanVars(func);
        const e = expressions(bools);
        rewrite(func, header, stateIndex, recognize(func, header, stateIndex, e), e);
      } catch (error) {
        if (error instanceof Mismatch) {
          continue;
        }
        throw error;
      }
      simplifyCfg(func);
      eliminateDeadCode(func);
      return true;
    }
  }
  return false;
};
