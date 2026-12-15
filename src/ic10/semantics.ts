const TWO_53 = 9007199254740992;
const MASK_53 = (1n << 53n) - 1n;
const MASK_54 = (1n << 54n) - 1n;
const BIT_53 = 1n << 53n;

export class IcError extends Error {
  constructor(readonly kind: string) {
    super(kind);
  }
}

const toInt64 = (d: number): bigint => {
  if (Number.isNaN(d)) {
    return -(1n << 63n);
  }
  return BigInt.asIntN(64, BigInt(Math.trunc(d)));
};

export const doubleToLong = (d: number, signed: boolean): bigint => {
  const value = toInt64(d % TWO_53);
  return signed ? value : value & MASK_54;
};

export const longToDouble = (l: bigint): number => {
  const negative = (l & BIT_53) !== 0n;
  let value = l & MASK_53;
  if (negative) {
    value = BigInt.asIntN(64, value | -(1n << 53n));
  }
  return Number(value);
};

const variableLong = (d: number, signed: boolean): bigint => {
  if (d < -9.223372036854776e18) {
    throw new IcError("ShiftUnderflow");
  }
  if (d > 9.223372036854776e18) {
    throw new IcError("ShiftOverflow");
  }
  return doubleToLong(d, signed);
};

const variableInt = (d: number): number => {
  if (d < -2147483648) {
    throw new IcError("ShiftUnderflow");
  }
  if (d > 2147483647) {
    throw new IcError("ShiftOverflow");
  }
  return Number.isNaN(d) ? -2147483648 : Math.trunc(d);
};

const shiftCount = (n: number): bigint => BigInt(n & 63);

export const roundHalfEven = (x: number): number => {
  if (!Number.isFinite(x)) {
    return x;
  }
  const floor = Math.floor(x);
  const diff = x - floor;
  if (diff > 0.5) {
    return floor + 1;
  }
  if (diff < 0.5) {
    return floor;
  }
  return floor % 2 === 0 ? floor : floor + 1;
};

const clampNet = (value: number, min: number, max: number): number => {
  if (value < min) {
    return min;
  }
  if (value > max) {
    return max;
  }
  return value;
};

export const netMax = (a: number, b: number): number => (a > b || Number.isNaN(a) ? a : b);
export const netMin = (a: number, b: number): number => (a < b || Number.isNaN(a) ? a : b);

const APPROX_FLOOR = 1.1210387714598537e-44;
const approxSpan = (a: number, b: number, c: number): number => Math.max(c * Math.max(Math.abs(a), Math.abs(b)), APPROX_FLOOR);
export const approx = (a: number, b: number, c: number): boolean => Math.abs(a - b) <= approxSpan(a, b, c);
const apart = (a: number, b: number, c: number): boolean => Math.abs(a - b) > approxSpan(a, b, c);

const bit = (b: boolean): number => (b ? 1 : 0);

const extract = (source: number, start: number, length: number): number => {
  const value = variableLong(source, false);
  const pos = variableInt(start);
  const len = variableInt(length);
  checkBitField(pos, len);
  const mask = len === 53 ? MASK_53 : (1n << BigInt(len)) - 1n;
  return longToDouble(((value & MASK_53) & (mask << BigInt(pos))) >> BigInt(pos));
};

const checkBitField = (pos: number, len: number): void => {
  if (len <= 0 || pos < 0) {
    throw new IcError("ShiftUnderflow");
  }
  if (pos >= 53) {
    throw new IcError("ShiftOverflow");
  }
  if (len > 53 || pos + len > 53) {
    throw new IcError("PayloadOverflow");
  }
};

export const insertBits = (target: number, source: number, start: number, length: number): number => {
  const value = variableLong(source, false);
  const pos = variableInt(start);
  const len = variableInt(length);
  checkBitField(pos, len);
  const base = doubleToLong(target, false) & MASK_53;
  const field = len === 53 ? MASK_53 : (1n << BigInt(len)) - 1n;
  const shifted = field << BigInt(pos);
  const cleared = base & ~shifted;
  const inserted = ((value & MASK_53 & field) << BigInt(pos)) & shifted;
  return longToDouble((cleared | inserted) & MASK_53);
};

const rotate = (a: number, b: number, left: boolean): number => {
  const value = variableLong(a, false) & MASK_54;
  const raw = variableInt(b);
  const amount = BigInt((((raw % 54) + 54) % 54));
  const result = left ? ((value << amount) | (value >> (54n - amount))) & MASK_54 : ((value >> amount) | (value << (54n - amount))) & MASK_54;
  return longToDouble(result);
};

export type PureOp = {
  arity: number;
  eval: (args: number[]) => number;
  commutative?: boolean;
  boolResult?: boolean;
};

const unary = (f: (a: number) => number, extra: Partial<PureOp> = {}): PureOp => ({ arity: 1, eval: (x) => f(x[0] ?? NaN), ...extra });
const binary = (f: (a: number, b: number) => number, extra: Partial<PureOp> = {}): PureOp => ({
  arity: 2,
  eval: (x) => f(x[0] ?? NaN, x[1] ?? NaN),
  ...extra,
});
const ternary = (f: (a: number, b: number, c: number) => number, extra: Partial<PureOp> = {}): PureOp => ({
  arity: 3,
  eval: (x) => f(x[0] ?? NaN, x[1] ?? NaN, x[2] ?? NaN),
  ...extra,
});

export const pureOps: Record<string, PureOp> = {
  move: unary((a) => a),
  add: binary((a, b) => a + b, { commutative: true }),
  sub: binary((a, b) => a - b),
  mul: binary((a, b) => a * b, { commutative: true }),
  div: binary((a, b) => a / b),
  mod: binary((a, b) => {
    const r = a % b;
    return r < 0 ? r + b : r;
  }),
  max: binary(netMax),
  min: binary(netMin),
  pow: binary((a, b) => Math.pow(a, b)),
  atan2: binary((a, b) => Math.atan2(a, b)),
  abs: unary(Math.abs),
  sqrt: unary(Math.sqrt),
  round: unary(roundHalfEven),
  trunc: unary(Math.trunc),
  ceil: unary(Math.ceil),
  floor: unary(Math.floor),
  exp: unary(Math.exp),
  log: unary(Math.log),
  sin: unary(Math.sin),
  cos: unary(Math.cos),
  tan: unary(Math.tan),
  asin: unary(Math.asin),
  acos: unary(Math.acos),
  atan: unary(Math.atan),
  sgn: unary((a) => (a > 0 ? 1 : a < 0 ? -1 : 0)),
  lerp: ternary((a, b, t) => a + (b - a) * clampNet(t, 0, 1)),
  clamp: ternary((a, lo, hi) => netMin(netMax(a, lo), hi)),
  select: ternary((c, a, b) => (c !== 0 ? a : b)),
  slt: binary((a, b) => bit(a < b), { boolResult: true }),
  sgt: binary((a, b) => bit(a > b), { boolResult: true }),
  sle: binary((a, b) => bit(a <= b), { boolResult: true }),
  sge: binary((a, b) => bit(a >= b), { boolResult: true }),
  seq: binary((a, b) => bit(a === b), { boolResult: true, commutative: true }),
  sne: binary((a, b) => bit(a !== b), { boolResult: true, commutative: true }),
  sap: ternary((a, b, c) => bit(approx(a, b, c)), { boolResult: true }),
  sna: ternary((a, b, c) => bit(apart(a, b, c)), { boolResult: true }),
  sltz: unary((a) => bit(a < 0), { boolResult: true }),
  sgtz: unary((a) => bit(a > 0), { boolResult: true }),
  slez: unary((a) => bit(a <= 0), { boolResult: true }),
  sgez: unary((a) => bit(a >= 0), { boolResult: true }),
  seqz: unary((a) => bit(a === 0), { boolResult: true }),
  snez: unary((a) => bit(a !== 0), { boolResult: true }),
  sapz: binary((a, c) => bit(approx(a, 0, c)), { boolResult: true }),
  snaz: binary((a, c) => bit(apart(a, 0, c)), { boolResult: true }),
  snan: unary((a) => bit(Number.isNaN(a)), { boolResult: true }),
  snanz: unary((a) => bit(!Number.isNaN(a)), { boolResult: true }),
  and: binary((a, b) => longToDouble(variableLong(a, true) & variableLong(b, true)), { commutative: true }),
  or: binary((a, b) => longToDouble(variableLong(a, true) | variableLong(b, true)), { commutative: true }),
  xor: binary((a, b) => longToDouble(variableLong(a, true) ^ variableLong(b, true)), { commutative: true }),
  nor: binary((a, b) => longToDouble(~(variableLong(a, true) | variableLong(b, true))), { commutative: true }),
  not: unary((a) => longToDouble(~variableLong(a, true))),
  srl: binary((a, b) => longToDouble(variableLong(a, false) >> shiftCount(variableInt(b)))),
  sra: binary((a, b) => longToDouble(variableLong(a, true) >> shiftCount(variableInt(b)))),
  sll: binary((a, b) => longToDouble(BigInt.asIntN(64, variableLong(a, true) << shiftCount(variableInt(b))))),
  sla: binary((a, b) => longToDouble(BigInt.asIntN(64, variableLong(a, true) << shiftCount(variableInt(b))))),
  rol: binary((a, b) => rotate(a, b, true)),
  ror: binary((a, b) => rotate(a, b, false)),
  ext: ternary(extract),
};

export const PICK = "pick";

export const pickValue = ([index = NaN, ...table]: number[]): number => table[roundHalfEven(index)] ?? NaN;

export const branchConditions: Record<string, { arity: number; test: (args: number[]) => boolean }> = {
  lt: { arity: 2, test: ([a = NaN, b = NaN]) => a < b },
  gt: { arity: 2, test: ([a = NaN, b = NaN]) => a > b },
  le: { arity: 2, test: ([a = NaN, b = NaN]) => a <= b },
  ge: { arity: 2, test: ([a = NaN, b = NaN]) => a >= b },
  eq: { arity: 2, test: ([a = NaN, b = NaN]) => a === b },
  ne: { arity: 2, test: ([a = NaN, b = NaN]) => a !== b },
  ap: { arity: 3, test: ([a = NaN, b = NaN, c = NaN]) => approx(a, b, c) },
  na: { arity: 3, test: ([a = NaN, b = NaN, c = NaN]) => apart(a, b, c) },
  ltz: { arity: 1, test: ([a = NaN]) => a < 0 },
  gtz: { arity: 1, test: ([a = NaN]) => a > 0 },
  lez: { arity: 1, test: ([a = NaN]) => a <= 0 },
  gez: { arity: 1, test: ([a = NaN]) => a >= 0 },
  eqz: { arity: 1, test: ([a = NaN]) => a === 0 },
  nez: { arity: 1, test: ([a = NaN]) => a !== 0 },
  apz: { arity: 2, test: ([a = NaN, c = NaN]) => approx(a, 0, c) },
  naz: { arity: 2, test: ([a = NaN, c = NaN]) => apart(a, 0, c) },
  nan: { arity: 1, test: ([a = NaN]) => Number.isNaN(a) },
};

export const packAscii6 = (text: string): number => {
  if (text.length === 0 || text.length > 6) {
    throw new IcError("InvalidStringLength");
  }
  let value = 0n;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code > 127) {
      throw new IcError("InvalidStringNonAscii");
    }
    value = (value << 8n) | BigInt(code);
  }
  return Number(value);
};
