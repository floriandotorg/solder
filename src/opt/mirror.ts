import { adjacent } from "../backend/ladder";
import { PICK, pureOps } from "../ic10/semantics";
import { konst, termEdges, vref, type Func, type Inst, type Operand } from "../ir/ir";
import { hubOf, splittable, websOf, type Spoke, type Web } from "./onehot";
import { simplifyCfg } from "./simplify";
import { CLAMPED_PROPS } from "./superopt";

const HUB = 0;
const ABOVE = 1;
const BELOW = 2;

const neighbour = (value: number, up: boolean): number => (value === 0 ? (up ? Number.MIN_VALUE : -Number.MIN_VALUE) : adjacent(value, up));

const mirrors = (pivot: number, below: Spoke, above: Spoke): boolean => {
  const image = (reading: number): number => pureOps.sub?.eval([pivot, reading]) ?? NaN;
  const entersAbove = (reading: number): boolean => image(reading) < below.enter;
  const staysAbove = (reading: number): boolean => image(reading) < reading;
  const staysBelow = (reading: number): boolean => reading < image(reading);
  return !entersAbove(above.enter) && entersAbove(neighbour(above.enter, true))
    && !staysAbove(above.leave) && staysAbove(neighbour(above.leave, true))
    && staysBelow(neighbour(below.leave, false)) && !staysBelow(below.leave);
};

const pivotOf = (below: Spoke, above: Spoke): number | undefined => {
  if (![below.enter, below.leave, above.enter, above.leave].every(Number.isFinite)) {
    return undefined;
  }
  const centres = [above.leave + above.leave, below.enter + above.enter, below.leave + below.leave];
  const candidates = [...centres, ...centres.flatMap((centre) => [neighbour(centre, true), neighbour(centre, false)])];
  return candidates.find((pivot) => Number.isFinite(pivot) && mirrors(pivot, below, above));
};

const recode = (func: Func, members: Set<number>, replace: (value: number) => number): (() => void) => {
  const coded = (o: Operand): Operand => (o.k === "c" ? konst(replace(o.v)) : o);
  const updates = [...func.blocks.values()].map((block) => {
    const edges = termEdges(block.term).map((edge) => {
      const { params } = func.block(edge.block);
      return { edge, args: edge.args.map((arg, n) => (members.has(params[n] ?? -1) ? coded(arg) : arg)) };
    });
    const insts = block.insts.map((inst): Inst => {
      if (inst.k !== "op") {
        return inst;
      }
      const [flag, ...arms] = inst.args;
      if (inst.op === "select" && members.has(inst.dst) && flag) {
        return { ...inst, args: [flag, ...arms.map(coded)] };
      }
      return inst.args.some((o) => o.k === "v" && members.has(o.id)) ? { ...inst, args: inst.args.map(coded) } : inst;
    });
    return (): void => {
      for (const { edge, args } of edges) {
        edge.args = args;
      }
      block.insts = insts;
    };
  });
  return (): void => {
    for (const update of updates) {
      update();
    }
  };
};

const mirrorBand = (func: Func, web: Web): boolean => {
  const hub = hubOf(func, web);
  const [first, second] = hub?.spokes ?? [];
  const [param] = hub?.header.params ?? [];
  if (!hub || !first || !second || param === undefined || web.start === undefined) {
    return false;
  }
  const [below, above] = first.op === "slt" ? [first, second] : [second, first];
  const pivot = pivotOf(below, above);
  const code = new Map([[web.start, HUB], [above.state, ABOVE], [below.state, BELOW]]);
  const compared = new Set<number>();
  const applyCodes = recode(func, web.members, (value) => {
    compared.add(value);
    return code.get(value) ?? value;
  });
  const sampled = hub.header.insts.some((inst) => "dst" in inst && inst.dst === below.reading);
  if (pivot === undefined || code.size !== 3 || !sampled || [...compared].some((value) => !code.has(value))) {
    return false;
  }
  applyCodes();
  const reading = vref(below.reading);
  const [image, picked, low, high, next] = [func.newVar(), func.newVar(), func.newVar(), func.newVar(), func.newVar()];
  const block = func.newBlock();
  block.insts.push(
    { k: "op", op: "sub", dst: image, args: [konst(pivot), reading] },
    { k: "op", op: PICK, dst: picked, args: [vref(param), konst(below.enter), reading, vref(image)] },
    { k: "op", op: "slt", dst: low, args: [reading, vref(picked)] },
    { k: "op", op: "slt", dst: high, args: [vref(image), vref(picked)] },
    { k: "op", op: "select", dst: next, args: [vref(low), konst(BELOW), vref(high)] },
  );
  block.term = { k: "jump", edge: { block: hub.latch.id, args: [vref(next)] } };
  hub.header.term = { k: "jump", edge: { block: block.id, args: [] } };
  simplifyCfg(func);
  const flags = new Map([[BELOW, low], [ABOVE, high]]);
  const engaged = new Set<number>();
  for (const other of func.blocks.values()) {
    other.insts = other.insts.map((inst): Inst => {
      if (inst.k !== "op" || (inst.op !== "seq" && inst.op !== "sne") || inst.args.length !== 2 || !inst.args.some((o) => o.k === "v" && o.id === next)) {
        return inst;
      }
      const value = inst.args.find((o) => o.k === "c");
      const flag = value?.k === "c" ? flags.get(value.v) : undefined;
      if (inst.op === "sne" && value?.k === "c" && value.v === HUB) {
        engaged.add(inst.dst);
      }
      return flag === undefined ? inst : { ...inst, op: inst.op === "seq" ? "move" : "seqz", args: [vref(flag)] };
    });
  }
  for (const other of func.blocks.values()) {
    other.insts = other.insts.map((inst): Inst =>
      (inst.k === "store" || inst.k === "storeBatch") && inst.prop.k === "c" && CLAMPED_PROPS.has(inst.prop.v) && inst.value.k === "v" && engaged.has(inst.value.id)
        ? { ...inst, value: vref(next) }
        : inst);
  }
  return true;
};

export const mirrorBands = (func: Func): boolean =>
  websOf(func).filter((web) => splittable(func, web)).some((web) => mirrorBand(func, web));
