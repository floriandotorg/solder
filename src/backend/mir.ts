export type MOperand = { k: "r"; id: number } | { k: "n"; v: number; text?: string } | { k: "d"; text: string };

export type MInst = { op: string; ops: MOperand[]; def?: number };

export type MTerm = { k: "jump"; target: number } | { k: "branch"; cond: string; ops: MOperand[]; then: number; else: number; invertible: boolean } | { k: "halt" };

export type MBlock = { id: number; insts: MInst[]; term: MTerm };

export type MFunc = { entry: number; blocks: Map<number, MBlock>; nextReg: number; nextBlock: number };

export const reg = (id: number): MOperand => ({ k: "r", id });
export const num = (v: number): MOperand => ({ k: "n", v });

export const instUsesRegs = (inst: MInst): number[] => inst.ops.flatMap((o, n) => (o.k === "r" && !(n === 0 && inst.def !== undefined) ? [o.id] : []));

export const termUsesRegs = (term: MTerm): number[] => (term.k === "branch" ? term.ops.flatMap((o) => (o.k === "r" ? [o.id] : [])) : []);

export const mSuccessors = (term: MTerm): number[] => (term.k === "jump" ? [term.target] : term.k === "branch" ? [term.then, term.else] : []);

export const NAN_SENSITIVE = new Set(["lt", "ge", "gt", "le", "ltz", "gez", "gtz", "lez"]);

export const INVERSE: Record<string, string> = {
  lt: "ge",
  ge: "lt",
  gt: "le",
  le: "gt",
  eq: "ne",
  ne: "eq",
  ap: "na",
  na: "ap",
  ltz: "gez",
  gez: "ltz",
  gtz: "lez",
  lez: "gtz",
  eqz: "nez",
  nez: "eqz",
  apz: "naz",
  naz: "apz",
  dse: "dns",
  dns: "dse",
};

