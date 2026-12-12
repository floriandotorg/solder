import type { DeviceInfo } from "../game";
import type { Expr, Param, Span } from "../lang/ast";
import type { Block, Operand } from "../ir/ir";

export type Scalar = { k: "num" } | { k: "bool" } | { k: "enum"; name: string };

export const NUM: Scalar = { k: "num" };
export const BOOL: Scalar = { k: "bool" };

export type Binding = { k: "pin"; pin: number } | { k: "self" } | { k: "ref"; id: Operand } | { k: "batch"; hash: number; name?: number; nameText?: string };

export type DeviceVal = { k: "device"; info: DeviceInfo; typeName: string; binding: Binding; label: string };

export type ModuleScope = {
  name: string;
  file?: string;
  env: Env;
  consts: Map<string, { expr: Expr; scope: ModuleScope }>;
  exports: Set<string>;
};

export type Env = { vars: Map<string, CVal>; parent?: Env; scope?: ModuleScope };

export const scopeOf = (env: Env): ModuleScope => {
  let root = env;
  while (root.parent) {
    root = root.parent;
  }
  if (!root.scope) {
    throw new Error("environment without module scope");
  }
  return root.scope;
};

export type FnLike = { name: string; params: Param[]; body: Expr; span: Span };

export type CVal =
  | { k: "scalar"; ty: Scalar; op: Operand }
  | DeviceVal
  | { k: "fn"; decl: FnLike; env: Env; id: number }
  | { k: "tuple"; items: CVal[] }
  | { k: "unit" }
  | { k: "never" }
  | { k: "slotRef"; dev: DeviceVal; slot: Operand }
  | { k: "batchProp"; dev: DeviceVal; prop: string; slot?: Operand }
  | { k: "enumType"; name: string }
  | { k: "deviceType"; info: DeviceInfo; typeName: string }
  | { k: "builtin"; name: string }
  | { k: "module"; scope: ModuleScope };

export type Shape = { k: "scalar"; ty: Scalar; index: number } | { k: "static"; value: CVal; key: string } | { k: "tuple"; items: Shape[] } | { k: "unit" };

export type Cont = { id: number; halt: boolean; join?: Block; shape?: Shape };

export const scalarName = (ty: Scalar): string => (ty.k === "enum" ? ty.name : ty.k);

export const describeValue = (v: CVal): string => {
  switch (v.k) {
    case "scalar":
      return scalarName(v.ty);
    case "device":
      return `device ${v.typeName}`;
    case "fn":
      return `function ${v.decl.name}`;
    case "tuple":
      return `(${v.items.map(describeValue).join(", ")})`;
    case "unit":
      return "nothing";
    case "never":
      return "never";
    case "slotRef":
      return `slot of ${v.dev.typeName}`;
    case "batchProp":
      return `batch property ${v.prop} (use .avg, .sum, .min or .max)`;
    case "enumType":
      return `enum type ${v.name}`;
    case "deviceType":
      return `device type ${v.typeName}`;
    case "builtin":
      return `builtin ${v.name}`;
    case "module":
      return `module ${v.scope.name}`;
  }
};

export const bindingKey = (b: Binding): string => {
  switch (b.k) {
    case "pin":
      return `d${b.pin}`;
    case "self":
      return "db";
    case "ref":
      return b.id.k === "c" ? `id${b.id.v}` : `idv${b.id.id}`;
    case "batch":
      return `batch${b.hash}:${b.name ?? ""}`;
  }
};

export const staticKey = (v: CVal): string | undefined => {
  switch (v.k) {
    case "device":
      return `dev:${v.typeName}:${bindingKey(v.binding)}`;
    case "fn":
      return `fn:${v.id}`;
    case "enumType":
      return `enum:${v.name}`;
    case "deviceType":
      return `type:${v.typeName}`;
    case "builtin":
      return `builtin:${v.name}`;
    case "module":
      return `module:${v.scope.name}`;
    case "unit":
      return "unit";
    default:
      return undefined;
  }
};
