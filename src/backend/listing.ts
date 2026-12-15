import { game, readFact, writeLimits } from "../game";
import { pureOps } from "../ic10/semantics";
import { experimental } from "../level";
import type { DeviceVal } from "../lower/values";
import { formatNumber } from "./emit";
import { sameBehaviour, type Knowledge, type Order } from "./replay";

type Node = { op: string; args: string[]; target?: { node: Node; pause: boolean } };

const STACK_POINTER = "sp";
const POINTER_PIN = "dr16";
const REGISTER = /^r(\d+)$/;
const FREE_REGISTERS = 16;
const MAX_ROUNDS = 4;
const TABLE_BITS = 53;
const MAX_SPACING = 12;
const MAX_THREADED = 1;
const MAX_DIGITS = 17;

const isBranch = (op: string): boolean => /^b[a-z]+$/.test(op) && !op.startsWith("br");

const isJump = (op: string): boolean => op === "j" || op === "jal" || isBranch(op);

const parse = (lines: string[]): Node[] | undefined => {
  const nodes: Node[] = lines.map((line) => {
    const [op = "", ...args] = line.split(" ");
    return { op, args };
  });
  for (const node of nodes) {
    if (node.op === "jr" || node.op.startsWith("br")) {
      return undefined;
    }
    if (!isJump(node.op)) {
      continue;
    }
    const text = node.args.at(-1) ?? "";
    const line = Number(text);
    const target = nodes[Math.abs(line)];
    if (!/^-?\d+$/.test(text) || !target) {
      return undefined;
    }
    node.target = { node: target, pause: line < 0 };
    node.args = node.args.slice(0, -1);
  }
  return nodes;
};

const printable = (token: string): boolean =>
  !/^[-+]?[\d.]/.test(token) || (/^-?(\d+\.?\d*|\.\d+)$/.test(token) && token.replace(/[-.]/g, "").replace(/^0+/, "").length <= MAX_DIGITS);

const render = (nodes: Node[]): string[] | undefined => {
  const index = new Map(nodes.map((node, n) => [node, n]));
  const lines: string[] = [];
  for (const node of nodes) {
    if (!node.target) {
      lines.push([node.op, ...node.args].join(" "));
      continue;
    }
    const line = index.get(node.target.node);
    if (line === undefined || (node.target.pause && line === 0)) {
      return undefined;
    }
    lines.push([node.op, ...node.args, `${node.target.pause ? "-" : ""}${line}`].join(" "));
  }
  return lines.length <= game.limits.lines && lines.every((line) => line.length <= game.limits.lineLength && line.split(" ").every(printable)) ? lines : undefined;
};

const copy = (nodes: Node[]): [Node[], (node: Node) => Node] => {
  const copies = new Map(nodes.map((node) => [node, { ...node, args: [...node.args] }]));
  for (const node of copies.values()) {
    if (node.target) {
      node.target = { node: copies.get(node.target.node) ?? node.target.node, pause: node.target.pause };
    }
  }
  return [[...copies.values()], (node) => copies.get(node) ?? node];
};

const retarget = (nodes: Node[], from: Node, to: Node, pause = false): void => {
  for (const node of nodes) {
    if (node.target?.node === from) {
      node.target = { node: to, pause: node.target.pause || pause };
    }
  }
};

const remove = (nodes: Node[], node: Node): boolean => {
  const index = nodes.indexOf(node);
  const next = nodes[index + 1];
  if (index < 0 || (!next && nodes.some((other) => other.target?.node === node))) {
    return false;
  }
  if (next) {
    retarget(nodes, node, next);
  }
  nodes.splice(index, 1);
  return true;
};

const insertBefore = (nodes: Node[], anchor: Node, inserted: Node[]): void => {
  const [first] = inserted;
  if (!first) {
    return;
  }
  retarget(nodes, anchor, first);
  nodes.splice(nodes.indexOf(anchor), 0, ...inserted);
};

const numeric = (text: string | undefined): number | undefined =>
  text !== undefined && /^-?(\d+\.?\d*|\.\d+)$/.test(text) ? Number(text) : undefined;

const REGISTER_WRITERS = new Set(["l", "lb", "lbn", "lbs", "lbns", "ls", "lr", "ld", "get", "getd", "pop", "peek"]);

const written = (node: Node): string | undefined => (!node.target && (pureOps[node.op] || REGISTER_WRITERS.has(node.op)) ? node.args[0] : undefined);

const registerIndex = (name: string): number | undefined => (name === STACK_POINTER ? 16 : name === "ra" ? 17 : REGISTER.test(name) ? Number(REGISTER.exec(name)?.[1]) : undefined);

const indirect = (name: string): string[] => {
  const index = registerIndex(name);
  return index === undefined ? [] : [`rr${index}`, `dr${index}`];
};

const sources = (node: Node): string[] => node.args.slice(written(node) === undefined ? 0 : 1);

const reads = (node: Node, register: string): boolean =>
  sources(node).includes(register) || node.args.some((arg) => indirect(register).includes(arg) || /^r{3,}\d+$/.test(arg))
  || (register === STACK_POINTER && ["push", "pop", "peek"].includes(node.op));

const substitute = (node: Node, from: string, to: string): void => {
  const [fromRegister, fromDevice] = indirect(from);
  const [toRegister, toDevice] = indirect(to);
  const destination = written(node) === undefined ? -1 : 0;
  node.args = node.args.map((arg, n) => (n !== destination && arg === from ? to : arg === fromRegister && toRegister ? toRegister : arg === fromDevice && toDevice ? toDevice : arg));
};

const mentions = (node: Node, register: string): boolean => reads(node, register) || written(node) === register;

const stepOf = (nodes: Node[], counter: string, op: string): Node[] =>
  nodes.filter((node) => node.op === op && node.args[0] === counter && node.args[1] === counter && numeric(node.args[2]) !== undefined);

type Counter = { counter: string; step: Node; wrap: Node; increment: number; modulus: number };

const counters = (nodes: Node[]): Counter[] => {
  const found: Counter[] = [];
  const candidates = new Set(nodes.flatMap((node) => (node.op === "mod" ? [node.args[0] ?? ""] : [])));
  for (const counter of candidates) {
    const [step, ...moreSteps] = stepOf(nodes, counter, "add");
    const [wrap, ...moreWraps] = stepOf(nodes, counter, "mod");
    const increment = numeric(step?.args[2]);
    const modulus = numeric(wrap?.args[2]);
    if (!step || !wrap || moreSteps.length || moreWraps.length || increment === undefined || modulus === undefined || !(increment > 0) || !(modulus > 0)) {
      continue;
    }
    if (nodes.some((node) => node !== step && node !== wrap && written(node) === counter)) {
      continue;
    }
    found.push({ counter, step, wrap, increment, modulus });
  }
  return found;
};

const unusedRegister = (nodes: Node[], taken: string[] = []): string | undefined => {
  for (let n = 0; n < FREE_REGISTERS; ++n) {
    const name = `r${n}`;
    if (!taken.includes(name) && !nodes.some((node) => mentions(node, name))) {
      return name;
    }
  }
  return undefined;
};

const shiftedCounters = (nodes: Node[]): Node[][] => {
  const results: Node[][] = [];
  for (const { counter, step, wrap, modulus } of counters(nodes)) {
    for (const offsetLine of nodes) {
      const [result, left, right] = offsetLine.args;
      const offset = offsetLine.op === "add" ? (left === counter ? numeric(right) : right === counter ? numeric(left) : undefined) : undefined;
      if (offset === undefined || !(offset > 0) || !result || result === counter || nodes.some((node) => node !== offsetLine && written(node) === result)) {
        continue;
      }
      const [shifted, at] = copy(nodes);
      const offsetCopy = at(offsetLine);
      at(wrap).args[2] = formatNumber(modulus + offset);
      insertBefore(shifted, at(step), [{ op: "max", args: [counter, counter, formatNumber(offset)] }]);
      for (const node of shifted) {
        substitute(node, result, counter);
      }
      if (!remove(shifted, offsetCopy)) {
        continue;
      }
      results.push(shifted);
      for (const guard of shifted) {
        const [target, condition, kept, other] = guard.args;
        if (guard.op === "select" && condition === counter && (kept === target || other === target)) {
          const [unguarded, inUnguarded] = copy(shifted);
          if (remove(unguarded, inUnguarded(guard))) {
            results.push(unguarded);
          }
        }
      }
    }
  }
  return results;
};

const poppedCursors = (nodes: Node[]): Node[][] => {
  const results: Node[][] = [];
  for (const { counter, step, wrap, increment, modulus } of counters(nodes)) {
    const cursors = nodes.filter((node) => node.op === "get" && node.args[1] === "db" && node.args[2] === counter);
    const [read] = cursors;
    if (counter !== STACK_POINTER || increment !== 1 || !Number.isInteger(modulus) || cursors.length !== 1 || !read || nodes.indexOf(read) > nodes.indexOf(step)) {
      continue;
    }
    const [popped, at] = copy(nodes);
    const destination = read.args[0] ?? "";
    const cursor = at(read);
    if (!remove(popped, at(step)) || !remove(popped, at(wrap))) {
      continue;
    }
    insertBefore(popped, cursor, [{ op: "select", args: [counter, counter, counter, formatNumber(modulus)] }]);
    cursor.op = "pop";
    cursor.args = [destination];
    results.push(popped);
  }
  return results;
};

const fieldWidth = (values: number[]): number => Math.max(1, ...values.map((value) => Math.ceil(Math.log2(value + 1))));

const table = (positions: number[], values: number[], width: number): number | undefined => {
  if (!values.every((value) => Number.isInteger(value) && value >= 0)) {
    return undefined;
  }
  const sorted = [...positions].sort((a, b) => a - b);
  if (sorted.some((position, n) => n > 0 && position - (sorted[n - 1] ?? 0) < width) || (sorted.at(-1) ?? 0) + width > TABLE_BITS) {
    return undefined;
  }
  let packed = 0n;
  positions.forEach((position, n) => {
    packed |= BigInt(values[n] ?? 0) << BigInt(position);
  });
  return Number(packed);
};

const substituteAll = (node: Node, mapping: Map<string, string>): void => {
  const destination = written(node) === undefined ? -1 : 0;
  const forms = [...mapping].flatMap(([from, to]) => indirect(from).map((form, n): [string, string | undefined] => [form, indirect(to)[n]]));
  node.args = node.args.map((arg, n) => {
    const plain = n !== destination ? mapping.get(arg) : undefined;
    const form = forms.find(([text]) => text === arg)?.[1];
    return plain ?? form ?? arg;
  });
};

const recodedCounters = (nodes: Node[]): Node[][] => {
  const results: Node[][] = [];
  for (const { counter, step, wrap, increment, modulus } of counters(nodes)) {
    const count = modulus / increment;
    const stepIndex = nodes.indexOf(step);
    const body = nodes.slice(0, stepIndex);
    const [anchorOriginal] = body;
    if (counter !== STACK_POINTER || !anchorOriginal || !Number.isInteger(count) || count < 2 || nodes.indexOf(wrap) !== stepIndex + 1
      || body.some((node) => node.target || ["push", "pop", "peek"].includes(node.op))) {
      continue;
    }
    const cycle = Array.from({ length: count }, (_, k) => k * increment);
    const values = new Map<string, number[]>([[counter, cycle]]);
    const roots = new Map<string, number[]>();
    const slice: Node[] = [];
    const uses: Node[] = [];
    const known = (arg: string): number[] | undefined => {
      const constant = numeric(arg);
      return values.get(arg) ?? (constant !== undefined ? cycle.map(() => constant) : undefined);
    };
    let valid = true;
    body.forEach((node, index) => {
      const pure = pureOps[node.op];
      const [result = "", ...operands] = node.args;
      const inputs = operands.map(known);
      const fresh = !body.slice(0, index).some((earlier) => !slice.includes(earlier) && mentions(earlier, result));
      if (pure && operands.length === pure.arity && result !== counter && !roots.has(result) && fresh && operands.some((arg) => values.has(arg))) {
        const columns = inputs.flatMap((input) => (input ? [input] : []));
        if (columns.length === inputs.length) {
          values.set(result, cycle.map((_, k) => pure.eval(columns.map((column) => column[k] ?? NaN))));
          slice.push(node);
          return;
        }
      }
      let used = false;
      for (const [register, held] of values) {
        if (!reads(node, register)) {
          continue;
        }
        const previous = roots.get(register);
        if ((previous && previous.join() !== held.join()) || node.args.includes(indirect(register)[0] ?? "")) {
          valid = false;
        }
        roots.set(register, held);
        used = true;
      }
      if (used) {
        uses.push(node);
      }
      const target = written(node);
      if (target === counter) {
        valid = false;
      } else if (target !== undefined) {
        values.delete(target);
      }
    });
    const later = nodes.slice(stepIndex + 2);
    if (!valid || later.some((node) => [...values.keys(), ...roots.keys()].some((register) => register !== counter && mentions(node, register)))) {
      continue;
    }
    const plans = [...roots.values()].map((held) => held.map((value) => value - (held[0] ?? 0)));
    for (let spacing = 1; spacing <= MAX_SPACING; ++spacing) {
      plans.push(cycle.map((_, k) => k * spacing));
    }
    const budget = slice.length + 2;
    for (const plan of plans) {
      if (new Set(plan).size !== count || plan.some((position) => !Number.isInteger(position) || position < 0) || plan[0] !== 0) {
        continue;
      }
      const successorWidth = fieldWidth(plan);
      const successor = table(plan, plan.map((_, k) => plan[(k + 1) % count] ?? 0), successorWidth);
      if (successor === undefined) {
        continue;
      }
      const computed: Node[] = [];
      const mapping = new Map<string, string>();
      let feasible = true;
      for (const [register, held] of roots) {
        const offset = held[0] ?? 0;
        const target = register === counter ? unusedRegister(nodes, [...mapping.values()]) : register;
        const width = fieldWidth(held);
        const packed = table(plan, held, width);
        if (plan.every((position, k) => position + offset === held[k]) && offset === 0) {
          mapping.set(register, counter);
        } else if (!target) {
          feasible = false;
        } else if (plan.every((position, k) => position + offset === held[k])) {
          mapping.set(register, target);
          computed.push({ op: "add", args: [target, counter, formatNumber(offset)] });
        } else if (packed !== undefined) {
          mapping.set(register, target);
          computed.push({ op: "ext", args: [target, formatNumber(packed), counter, String(width)] });
        } else {
          feasible = false;
        }
      }
      if (!feasible || computed.length + 1 >= budget) {
        continue;
      }
      const [recoded, at] = copy(nodes);
      const anchor = at(anchorOriginal);
      for (const node of uses) {
        substituteAll(at(node), mapping);
      }
      const removed = slice.filter((node) => node !== anchorOriginal).every((node) => remove(recoded, at(node)));
      insertBefore(recoded, anchor, computed);
      if (!removed || (slice.includes(anchorOriginal) && !remove(recoded, anchor)) || !remove(recoded, at(wrap))) {
        continue;
      }
      const successorLine = at(step);
      successorLine.op = "ext";
      successorLine.args = [counter, formatNumber(successor), counter, String(successorWidth)];
      results.push(recoded);
    }
  }
  return results;
};

const PAUSES = new Set(["yield", "sleep"]);

const flowsOn = (node: Node | undefined): boolean => !!node && !(node.op === "j" && node.target) && node.op !== "jr" && node.op !== "hcf";

const threadPauses = (nodes: Node[]): void => {
  for (let n = 0; n + 1 < nodes.length; ++n) {
    const pause = nodes[n];
    const jump = nodes[n + 1];
    if (pause?.op !== "yield" || jump?.op !== "j" || !jump.target || jump.target.pause || nodes.some((node) => node.target?.node === jump)) {
      continue;
    }
    const start = nodes.indexOf(jump.target.node);
    const prefix: Node[] = [];
    let at = start;
    while (nodes[at] && pureOps[nodes[at]?.op ?? ""] && prefix.length < MAX_THREADED) {
      prefix.push(nodes[at] ?? { op: "", args: [] });
      ++at;
    }
    const exit = nodes[at];
    if (start < 0 || exit?.op !== "j" || !exit.target || exit.target.pause || nodes.indexOf(exit.target.node) === 0) {
      continue;
    }
    const replacement: Node[] = [...prefix.map((node) => ({ op: node.op, args: [...node.args] })), { op: "j", args: [], target: { node: exit.target.node, pause: true } }];
    const [first] = replacement;
    if (first) {
      retarget(nodes, pause, first);
    }
    nodes.splice(n, 2, ...replacement);
  }
};

const dropPointerReset = (nodes: Node[]): void => {
  const [first] = nodes;
  if (first?.op === "move" && first.args[0] === STACK_POINTER && first.args[1] === "0" && !nodes.some((node) => node.target?.node === first)) {
    nodes.shift();
  }
};

const dropUnreachable = (nodes: Node[]): void => {
  const reached = new Set<Node>();
  const pending: Node[] = nodes[0] ? [nodes[0]] : [];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (reached.has(node)) {
      continue;
    }
    reached.add(node);
    const next = nodes[nodes.indexOf(node) + 1];
    if (node.target) {
      pending.push(node.target.node);
    }
    if (flowsOn(node) && next) {
      pending.push(next);
    }
  }
  for (const node of [...nodes]) {
    if (!reached.has(node) && !nodes.some((other) => other.target?.node === node)) {
      nodes.splice(nodes.indexOf(node), 1);
    }
  }
};

const rotatedLoops = (nodes: Node[]): Node[][] => {
  const results: Node[][] = [];
  nodes.forEach((branch, last) => {
    const head = branch.target && !branch.target.pause && isBranch(branch.op) ? nodes.indexOf(branch.target.node) : -1;
    if (head < 0 || head >= last) {
      return;
    }
    const loop = nodes.slice(head, last);
    const pauses = loop.filter((node) => PAUSES.has(node.op));
    const [pause] = pauses;
    const middle = pause ? loop.indexOf(pause) : -1;
    if (pauses.length !== 1 || pause?.op !== "yield" || middle <= 0 || middle === loop.length - 1 || loop.some((node) => node.target)) {
      return;
    }
    if (nodes.some((node, n) => node.target && (n < head || n > last) && loop.includes(node.target.node) && node.target.node !== loop[0])) {
      return;
    }
    const [rotated, at] = copy(nodes);
    const before = loop.slice(0, middle).map(at);
    const after = loop.slice(middle + 1).map(at);
    const [entry] = before;
    const [resume] = after;
    const back = at(branch);
    if (!entry || !resume) {
      return;
    }
    back.target = { node: resume, pause: true };
    const enter: Node = { op: "j", args: [], target: { node: entry, pause: false } };
    const entered = head === 0 || flowsOn(rotated[head - 1]);
    rotated.splice(head, last - head, ...(entered ? [enter] : []), ...after, ...before);
    threadPauses(rotated);
    dropPointerReset(rotated);
    dropUnreachable(rotated);
    results.push(rotated);
  });
  return results;
};

const GENERATORS = [shiftedCounters, poppedCursors, recodedCounters, rotatedLoops];

export const listingKnowledge = (devices: DeviceVal[]): { knowledge: Knowledge; order: Order } => {
  if (!experimental()) {
    return { knowledge: { facts: new Map(), limits: new Map() }, order: "exact" };
  }
  const facts = new Map<string, NonNullable<ReturnType<typeof readFact>>>();
  const limits = new Map<string, readonly [number, number]>();
  for (const device of devices) {
    const place = device.binding.k === "pin" ? `d${device.binding.pin}` : device.binding.k === "self" ? "db" : undefined;
    if (!place) {
      continue;
    }
    for (const name of device.info.read) {
      const fact = readFact(device.info.prefab, name);
      if (fact) {
        facts.set(`${place} ${name}`, fact);
      }
    }
    const range = writeLimits(device.info.prefab, "Setting");
    if (range) {
      limits.set(`${place} Setting`, range);
    }
  }
  return { knowledge: { facts, limits, overwrites: true }, order: "perDevice" };
};

export const refineListing = (lines: string[], devices: DeviceVal[]): string[] | undefined => {
  const { knowledge, order } = listingKnowledge(devices);
  let best: string[] | undefined;
  for (let round = 0; round < MAX_ROUNDS; ++round) {
    const current = best ?? lines;
    const nodes = parse(current);
    if (!nodes) {
      break;
    }
    const shorter = GENERATORS.flatMap((generate) => generate(nodes))
      .flatMap((candidate) => {
        const rendered = render(candidate);
        return rendered && rendered.length < current.length ? [rendered] : [];
      })
      .sort((a, b) => a.length - b.length)
      .find((candidate) => sameBehaviour(lines, candidate, knowledge, order));
    if (!shorter) {
      break;
    }
    best = shorter;
  }
  return best;
};
