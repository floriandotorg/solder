import type { ReadFact } from "../game";

export type MOperand = { k: "r"; id: number } | { k: "n"; v: number; text?: string } | { k: "d"; text: string } | { k: "x"; id: number; table: number[] };

export type MInst = { op: string; ops: MOperand[]; def?: number; keeps?: number; fact?: ReadFact };

export const SPARE = "__spare";

export type MTerm = { k: "jump"; target: number } | { k: "branch"; cond: string; ops: MOperand[]; then: number; else: number; invertible: boolean } | { k: "halt" };

export type MBlock = { id: number; insts: MInst[]; term: MTerm };

export type MFunc = { entry: number; blocks: Map<number, MBlock>; nextReg: number; nextBlock: number };

export const reg = (id: number): MOperand => ({ k: "r", id });
export const num = (v: number): MOperand => ({ k: "n", v });

export const indirect = (id: number, table: number[]): MOperand => ({ k: "x", id, table });

const operandRegs = (o: MOperand): number[] => (o.k === "r" ? [o.id] : o.k === "x" ? [o.id, ...o.table] : []);

export const instUsesRegs = (inst: MInst): number[] => inst.ops.flatMap((o, n) => (n === 0 && inst.def !== undefined && o.k !== "x" ? [] : operandRegs(o)));

export const termUsesRegs = (term: MTerm): number[] => (term.k === "branch" ? term.ops.flatMap(operandRegs) : []);

export const mSuccessors = (term: MTerm): number[] => (term.k === "jump" ? [term.target] : term.k === "branch" ? [term.then, term.else] : []);

export const NAN_SENSITIVE = new Set(["lt", "ge", "gt", "le", "ltz", "gez", "gtz", "lez", "ap", "na", "apz", "naz"]);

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

