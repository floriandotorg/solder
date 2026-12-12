import { deviceTypes, game, housingType, lookupPrefabHash, prefabHash, type DeviceInfo } from "../game";
import { packAscii6, pureOps } from "../ic10/semantics";
import { CompileError, type Expr, type Item, type MatchArm, type Pattern, type Program, type Span, type Stmt, type TypeExpr } from "../lang/ast";
import { Func, konst, vref, type Block, type BatchRef, type DeviceRef, type Inst, type Operand } from "../ir/ir";
import { stdModules } from "../std";
import { parse } from "../lang/parser";
import { BOOL, NUM, bindingKey, describeValue, scalarName, scopeOf, staticKey, type CVal, type Cont, type DeviceVal, type Env, type FnLike, type ModuleScope, type Scalar, type Shape } from "./values";

const BOOL_PROPS = new Set(["On", "Open", "Lock", "Activate", "Power", "Error"]);
const ENUM_PROPS: Record<string, string> = { Color: "Color" };
const SLOT_BOOL_PROPS = new Set(["Occupied", "On", "Open", "Lock"]);
const SLOT_ENUM_PROPS: Record<string, string> = { Class: "SlotClass", SortingClass: "SortingClass" };
const BATCH_MODES: Record<string, number> = { avg: 0, average: 0, sum: 1, min: 2, minimum: 2, max: 3, maximum: 3 };
const UNARY_BUILTINS = new Set(["abs", "sqrt", "round", "trunc", "ceil", "floor", "exp", "log", "sin", "cos", "tan", "asin", "acos", "atan", "sgn"]);
const BINARY_BUILTINS = new Set(["pow", "atan2"]);
const TERNARY_BUILTINS = new Set(["lerp", "clamp"]);
const OTHER_BUILTINS = new Set(["min", "max", "isnan", "approx", "rand", "num", "bits", "hash", "str"]);
const ARITH: Record<string, string> = { "+": "add", "-": "sub", "*": "mul", "/": "div", "%": "mod", "**": "pow" };
const BITWISE: Record<string, string> = { "&": "and", "|": "or", "^": "xor", "<<": "sll", ">>": "sra", ">>>": "srl" };
const COMPARE: Record<string, string> = { "<": "slt", "<=": "sle", ">": "sgt", ">=": "sge", "==": "seq", "!=": "sne" };

const CONSTANT_STEP_LIMIT = 100000;

const evaluateConstant = (func: Func, entry: number, result: Operand): number | undefined => {
  const values = new Map<number, number>();
  const read = (o: Operand): number | undefined => (o.k === "c" ? o.v : values.get(o.id));
  let block = func.blocks.get(entry);
  for (let steps = 0; block && steps < CONSTANT_STEP_LIMIT; ++steps) {
    for (const inst of block.insts) {
      const pure = inst.k === "op" ? pureOps[inst.op] : undefined;
      if (inst.k !== "op" || !pure) {
        return undefined;
      }
      const args = inst.args.map(read);
      if (args.some((a) => a === undefined)) {
        return undefined;
      }
      try {
        values.set(inst.dst, pure.eval(args.map((a) => a ?? NaN)));
      } catch {
        return undefined;
      }
    }
    const term = block.term;
    if (term.k === "halt") {
      return read(result);
    }
    const cond = term.k === "branch" ? read(term.cond) : 0;
    if (cond === undefined) {
      return undefined;
    }
    const edge = term.k === "jump" ? term.edge : cond !== 0 ? term.then : term.else;
    const target = func.blocks.get(edge.block);
    const args = edge.args.map(read);
    if (!target || args.some((a) => a === undefined)) {
      return undefined;
    }
    target.params.forEach((param, n) => values.set(param, args[n] ?? NaN));
    block = target;
  }
  return undefined;
};

const createScope = (name: string, file?: string): ModuleScope => {
  const scope: ModuleScope = { name, file, env: { vars: new Map() }, consts: new Map(), exports: new Set() };
  scope.env.scope = scope;
  return scope;
};

type UserEnum = { name: string; variants: Map<string, number> };

export type EnumEncoding = Map<string, Map<string, number>>;

export type LowerResult = {
  func: Func;
  devices: DeviceVal[];
  presenceChecked: Set<string>;
  enums: { name: string; variants: string[]; values: number[] }[];
  observedEnums: Set<string>;
};

export const lowerProgram = (program: Program, encoding?: EnumEncoding): LowerResult => new Lowerer(program, encoding).run();

class Lowerer {
  private readonly func = new Func();
  private cur: Block | undefined;
  private readonly mainScope: ModuleScope = createScope("program");
  private readonly globals: Env = this.mainScope.env;
  private readonly modules = new Map<string, ModuleScope | "loading">();
  private readonly enums = new Map<string, UserEnum>();
  private readonly bareVariants = new Map<string, { enumName: string; value: number }[]>();
  private readonly constCache = new Map<Expr, Extract<CVal, { k: "scalar" }>>();
  private readonly constActive = new Set<Expr>();
  private readonly memo = new Map<string, { entry: Block; params: number }>();
  private readonly active = new Map<number, number>();
  private readonly devices: DeviceVal[] = [];
  private readonly presenceChecked = new Set<string>();
  private contCounter = 0;
  private fnCounter = -1;
  private readonly fnIds = new Map<object, number>();
  private readonly haltCont: Cont = { id: 0, halt: true };

  private readonly observedEnums = new Set<string>();

  constructor(
    private readonly program: Program,
    private readonly encoding?: EnumEncoding,
  ) {}

  run(): LowerResult {
    for (const item of this.program.items) {
      this.declare(item, this.mainScope);
    }
    const main = this.globals.vars.get("main");
    if (!main || main.k !== "fn") {
      throw new CompileError("program needs a 'fn main()'");
    }
    const entry = this.func.newBlock();
    this.func.entry = entry.id;
    this.cur = entry;
    const args = main.decl.params.map((p) => {
      if (!p.init) {
        throw new CompileError(`main parameter '${p.name}' needs an initial value`, p.span);
      }
      return this.value(p.init, this.globals);
    });
    this.callFunction(main, args, this.haltCont, main.decl.span);
    const enums = [...this.enums.values()].map((e) => ({ name: e.name, variants: [...e.variants.keys()], values: [...e.variants.values()] }));
    return { func: this.func, devices: this.devices, presenceChecked: this.presenceChecked, enums, observedEnums: this.observedEnums };
  }

  private declare(item: Item, scope: ModuleScope): void {
    if (item.k === "import") {
      this.declareImport(item, scope);
      return;
    }
    const isMain = scope === this.mainScope;
    if (scope.exports.has(item.name) || scope.env.vars.has(item.name) || scope.consts.has(item.name) || (isMain && this.enums.has(item.name))) {
      throw new CompileError(`'${item.name}' is declared twice`, item.span);
    }
    if (!isMain && (item.k === "enum" || item.k === "device")) {
      throw new CompileError(`library modules cannot declare ${item.k === "enum" ? "enums" : "devices"}`, item.span);
    }
    scope.exports.add(item.name);
    switch (item.k) {
      case "enum": {
        const variants = new Map<string, number>();
        let next = 0;
        for (const v of item.variants) {
          const value = this.encoding?.get(item.name)?.get(v.name) ?? v.value ?? next;
          variants.set(v.name, value);
          next = value + 1;
          this.bareVariants.set(v.name, [...(this.bareVariants.get(v.name) ?? []), { enumName: item.name, value }]);
        }
        this.enums.set(item.name, { name: item.name, variants });
        return;
      }
      case "const":
        scope.consts.set(item.name, { expr: item.value, scope });
        return;
      case "fn":
        scope.env.vars.set(item.name, { k: "fn", decl: item, env: scope.env, id: this.fnId(item) });
        return;
      case "device": {
        const info = this.deviceType(item.type, item.span);
        let binding: DeviceVal["binding"];
        switch (item.binding.k) {
          case "pin":
            binding = { k: "pin", pin: item.binding.pin };
            break;
          case "self":
            binding = { k: "self" };
            break;
          case "batch":
            binding = { k: "batch", hash: info.hash, name: item.binding.name === undefined ? undefined : prefabHash(item.binding.name), nameText: item.binding.name };
            break;
          case "reference": {
            const id = this.constValue(item.binding.id, item.span);
            binding = { k: "ref", id: konst(id) };
            break;
          }
        }
        const device: DeviceVal = { k: "device", info, typeName: item.type, binding, label: item.name };
        this.devices.push(device);
        this.globals.vars.set(item.name, device);
        return;
      }
    }
  }

  private declareImport(item: Extract<Item, { k: "import" }>, scope: ModuleScope): void {
    const [root, moduleName, member, ...rest] = item.path;
    if (root === "std" && moduleName !== undefined && member !== undefined && rest.length === 0 && item.names === undefined) {
      this.declareImport({ k: "import", path: [root, moduleName], names: [{ name: member, alias: item.alias, span: item.span }], span: item.span }, scope);
      return;
    }
    const module = this.loadModule(item.path, item.span);
    const bind = (name: string, span: Span, value: () => void): void => {
      if (scope.env.vars.has(name) || scope.consts.has(name) || scope.exports.has(name)) {
        throw new CompileError(`'${name}' is declared twice`, span);
      }
      value();
    };
    const importMember = (member: string, as: string, span: Span): void => {
      const fn = module.exports.has(member) ? module.env.vars.get(member) : undefined;
      const constant = module.exports.has(member) ? module.consts.get(member) : undefined;
      if (!fn && !constant) {
        throw new CompileError(this.missingMember(module, member), span);
      }
      bind(as, span, () => {
        if (fn) {
          scope.env.vars.set(as, fn);
        } else if (constant) {
          scope.consts.set(as, constant);
        }
      });
    };
    if (item.names === "all") {
      for (const member of module.exports) {
        importMember(member, member, item.span);
      }
      return;
    }
    if (item.names) {
      for (const name of item.names) {
        importMember(name.name, name.alias ?? name.name, name.span);
      }
      return;
    }
    const alias = item.alias ?? item.path[item.path.length - 1] ?? module.name;
    bind(alias, item.span, () => scope.env.vars.set(alias, { k: "module", scope: module }));
  }

  private missingMember(module: ModuleScope, member: string): string {
    const lower = member.toLowerCase();
    const suggestions = [...module.exports]
      .map((k) => ({ k, d: k.toLowerCase().includes(lower) ? 0 : editDistance(k.toLowerCase(), lower) }))
      .filter((x) => x.d <= Math.max(2, Math.floor(member.length / 3)))
      .sort((a, b) => a.d - b.d)
      .slice(0, 3)
      .map((x) => x.k);
    return `${module.name} has no member '${member}'${suggestions.length ? `, did you mean ${suggestions.join(", ")}?` : ""}`;
  }

  private loadModule(path: string[], span: Span): ModuleScope {
    const name = path.join(".");
    const cached = this.modules.get(name);
    if (cached === "loading") {
      throw new CompileError(`module ${name} imports itself`, span);
    }
    if (cached) {
      return cached;
    }
    const [root, member, ...rest] = path;
    const source = root === "std" && member !== undefined && rest.length === 0 ? stdModules[member] : undefined;
    if (source === undefined) {
      const known = Object.keys(stdModules).map((m) => `std.${m}`);
      throw new CompileError(`unknown module '${name}' (available: ${known.join(", ")})`, span);
    }
    this.modules.set(name, "loading");
    const file = `std/${member}.solder`;
    const scope = createScope(name, file);
    for (const item of parse(source, file).items) {
      this.declare(item, scope);
    }
    this.modules.set(name, scope);
    return scope;
  }

  private fnId(key: object): number {
    const existing = this.fnIds.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const id = ++this.fnCounter;
    this.fnIds.set(key, id);
    return id;
  }

  private deviceType(name: string, span: Span): DeviceInfo {
    const info = deviceTypes.get(name);
    if (!info) {
      const lower = name.toLowerCase();
      const suggestions = [...deviceTypes.keys()]
        .map((k) => ({ k, d: k.toLowerCase().includes(lower) ? 0 : editDistance(k.toLowerCase(), lower) }))
        .filter((x) => x.d <= Math.max(2, Math.floor(name.length / 4)))
        .sort((a, b) => a.d - b.d || a.k.length - b.k.length)
        .slice(0, 6)
        .map((x) => x.k);
      throw new CompileError(`unknown device type '${name}'${suggestions.length ? `, did you mean ${suggestions.join(", ")}?` : ""}`, span);
    }
    return info;
  }

  private constScalar(expr: Expr, span: Span, env: Env = this.globals): Extract<CVal, { k: "scalar" }> {
    const saved = this.cur;
    const existing = new Set(this.func.blocks.keys());
    const scratch = this.func.newBlock();
    this.cur = scratch;
    const v = this.value(expr, env);
    const value = v.k === "scalar" ? (v.op.k === "c" ? v.op.v : evaluateConstant(this.func, scratch.id, v.op)) : undefined;
    for (const id of [...this.func.blocks.keys()]) {
      if (!existing.has(id)) {
        this.func.blocks.delete(id);
      }
    }
    this.cur = saved;
    if (v.k !== "scalar" || value === undefined) {
      throw new CompileError("expected a compile-time constant", span);
    }
    return { ...v, op: konst(value) };
  }

  private constValue(expr: Expr, span: Span): number {
    const v = this.constScalar(expr, span).op;
    return v.k === "c" ? v.v : NaN;
  }

  private emit(inst: Inst): void {
    this.cur?.insts.push(inst);
  }

  private fresh(): number {
    return this.func.newVar();
  }

  private op(name: string, args: Operand[]): Operand {
    const pure = pureOps[name];
    if (pure && args.every((a) => a.k === "c")) {
      try {
        return konst(pure.eval(args.map((a) => (a.k === "c" ? a.v : NaN))));
      } catch {
        return this.emitOp(name, args);
      }
    }
    return this.emitOp(name, args);
  }

  private emitOp(name: string, args: Operand[]): Operand {
    const dst = this.fresh();
    this.emit({ k: "op", op: name, dst, args });
    return vref(dst);
  }

  private lookup(env: Env | undefined, name: string): CVal | undefined {
    for (let scope = env; scope; scope = scope.parent) {
      const v = scope.vars.get(name);
      if (v) {
        return v;
      }
    }
    return undefined;
  }

  private resolveName(name: string, env: Env, span: Span): CVal {
    const local = this.lookup(env, name);
    if (local) {
      return local;
    }
    const constant = scopeOf(env).consts.get(name);
    if (constant) {
      return this.constant(name, constant.expr, constant.scope, span);
    }
    if (name === "self") {
      return { k: "device", info: housingType(), typeName: "CircuitHousing", binding: { k: "self" }, label: "self" };
    }
    if (this.enums.has(name) || game.enums[name]) {
      return { k: "enumType", name };
    }
    const variants = this.bareVariants.get(name);
    if (variants) {
      const [only] = variants;
      if (variants.length > 1 || !only) {
        throw new CompileError(`'${name}' is ambiguous, qualify it as ${variants.map((v) => `${v.enumName}.${name}`).join(" or ")}`, span);
      }
      return { k: "scalar", ty: { k: "enum", name: only.enumName }, op: konst(only.value) };
    }
    if (UNARY_BUILTINS.has(name) || BINARY_BUILTINS.has(name) || TERNARY_BUILTINS.has(name) || OTHER_BUILTINS.has(name)) {
      return { k: "builtin", name };
    }
    const info = deviceTypes.get(name);
    if (info) {
      return { k: "deviceType", info, typeName: name };
    }
    throw new CompileError(`unknown name '${name}'`, span);
  }

  private constant(name: string, expr: Expr, scope: ModuleScope, span: Span): Extract<CVal, { k: "scalar" }> {
    const cached = this.constCache.get(expr);
    if (cached) {
      return cached;
    }
    if (this.constActive.has(expr)) {
      throw new CompileError(`constant '${name}' refers to itself`, span);
    }
    this.constActive.add(expr);
    try {
      const result = this.constScalar(expr, expr.span, scope.env);
      this.constCache.set(expr, result);
      return result;
    } finally {
      this.constActive.delete(expr);
    }
  }

  private moduleMember(module: ModuleScope, name: string, span: Span): CVal {
    if (module.exports.has(name)) {
      const fn = module.env.vars.get(name);
      if (fn) {
        return fn;
      }
      const constant = module.consts.get(name);
      if (constant) {
        return this.constant(name, constant.expr, constant.scope, span);
      }
    }
    throw new CompileError(this.missingMember(module, name), span);
  }

  private enumVariant(enumName: string, variant: string, span: Span): number {
    const user = this.enums.get(enumName);
    const value = user ? user.variants.get(variant) : game.enums[enumName]?.[variant];
    if (value === undefined) {
      const options = user ? [...user.variants.keys()] : Object.keys(game.enums[enumName] ?? {});
      throw new CompileError(`enum ${enumName} has no variant '${variant}' (variants: ${options.slice(0, 12).join(", ")}${options.length > 12 ? ", ..." : ""})`, span);
    }
    return value;
  }

  private enumVariants(enumName: string): number[] {
    const user = this.enums.get(enumName);
    return [...new Set(user ? user.variants.values() : Object.values(game.enums[enumName] ?? {}))];
  }

  value(expr: Expr, env: Env): CVal {
    return this.expr(expr, env, undefined);
  }

  private scalarOf(expr: Expr, env: Env, what: string): { ty: Scalar; op: Operand } {
    const v = this.value(expr, env);
    if (v.k === "never") {
      return { ty: NUM, op: konst(0) };
    }
    if (v.k !== "scalar") {
      throw new CompileError(`${what} must be a value, found ${describeValue(v)}`, expr.span);
    }
    return v;
  }

  private numeric(expr: Expr, env: Env, what: string): Operand {
    const v = this.scalarOf(expr, env, what);
    if (v.ty.k === "enum") {
      throw new CompileError(`${what} is enum ${v.ty.name}, convert it with num(...) first`, expr.span);
    }
    return v.op;
  }

  private boolean(expr: Expr, env: Env, what: string): Operand {
    const v = this.scalarOf(expr, env, what);
    if (v.ty.k !== "bool") {
      throw new CompileError(`${what} must be bool, found ${scalarName(v.ty)} (compare it, e.g. x != 0)`, expr.span);
    }
    return v.op;
  }

  private expr(expr: Expr, env: Env, tail: Cont | undefined): CVal {
    if (!this.cur) {
      return { k: "never" };
    }
    switch (expr.k) {
      case "num":
        return { k: "scalar", ty: NUM, op: konst(expr.value) };
      case "bool":
        return { k: "scalar", ty: BOOL, op: konst(expr.value ? 1 : 0) };
      case "str":
        throw new CompileError("strings are only allowed in hash(...), str(...) and 'named'", expr.span);
      case "name":
        return this.resolveName(expr.name, env, expr.span);
      case "field":
        return this.field(this.value(expr.target, env), expr.name, expr.span);
      case "call":
        return this.call(expr, env, tail);
      case "unary":
        return this.unary(expr, env);
      case "binary":
        return this.binary(expr, env);
      case "if":
        return this.ifExpr(expr, env, tail);
      case "match":
        return this.match(expr, env, tail);
      case "block":
        return this.block(expr, env, tail);
      case "lambda":
        return { k: "fn", decl: { name: "lambda", params: expr.params, body: expr.body, span: expr.span }, env, id: this.fnId(expr) * 1000003 + ++this.closureCounter };
      case "tuple":
        return { k: "tuple", items: expr.items.map((e) => this.value(e, env)) };
    }
  }

  private closureCounter = -1;

  private field(target: CVal, name: string, span: Span): CVal {
    switch (target.k) {
      case "enumType":
        return { k: "scalar", ty: { k: "enum", name: target.name }, op: konst(this.enumVariant(target.name, name, span)) };
      case "module":
        return this.moduleMember(target.scope, name, span);
      case "deviceType":
        if (name === "hash") {
          return { k: "scalar", ty: NUM, op: konst(target.info.hash) };
        }
        throw new CompileError(`device type ${target.typeName} only has '.hash'`, span);
      case "device":
        return this.deviceField(target, name, span);
      case "slotRef":
        return this.slotField(target.dev, target.slot, name, span);
      case "batchProp":
        return this.batchRead(target, name, span);
      case "tuple": {
        const index = /^_(\d+)$/.exec(name);
        const item = index?.[1] === undefined ? undefined : target.items[Number(index[1])];
        if (!item) {
          throw new CompileError(`tuple has no field '${name}'`, span);
        }
        return item;
      }
      default:
        throw new CompileError(`${describeValue(target)} has no field '${name}'`, span);
    }
  }

  private logicType(dev: DeviceVal, name: string, span: Span, mode: "read" | "write"): number {
    const id = game.logicTypes[name];
    if (id === undefined) {
      throw new CompileError(`'${name}' is not a logic type`, span);
    }
    const allowed = mode === "read" ? dev.info.read : dev.info.write;
    if (!allowed.includes(name)) {
      throw new CompileError(`${dev.typeName} (${dev.info.name}) cannot ${mode} ${name}; ${mode}able: ${allowed.join(", ") || "nothing"}`, span);
    }
    return id;
  }

  private propType(name: string): Scalar {
    if (BOOL_PROPS.has(name)) {
      return BOOL;
    }
    const enumName = ENUM_PROPS[name];
    return enumName ? { k: "enum", name: enumName } : NUM;
  }

  private slotPropType(name: string): Scalar {
    if (SLOT_BOOL_PROPS.has(name)) {
      return BOOL;
    }
    const enumName = SLOT_ENUM_PROPS[name];
    return enumName ? { k: "enum", name: enumName } : NUM;
  }

  private deviceRef(dev: DeviceVal): DeviceRef {
    switch (dev.binding.k) {
      case "pin":
        return { k: "pin", pin: dev.binding.pin };
      case "self":
        return { k: "self" };
      case "ref":
        return { k: "ref", id: dev.binding.id };
      case "batch":
        throw new Error("batch device has no single reference");
    }
  }

  private batchRef(dev: DeviceVal): BatchRef {
    if (dev.binding.k !== "batch") {
      throw new Error("not a batch device");
    }
    return { hash: konst(dev.binding.hash), name: dev.binding.name === undefined ? undefined : konst(dev.binding.name) };
  }

  private deviceField(dev: DeviceVal, name: string, span: Span): CVal {
    if (dev.binding.k === "batch") {
      if (name === "count") {
        const dst = this.fresh();
        this.emit({ k: "loadBatch", dst, batch: this.batchRef(dev), prop: konst(game.logicTypes["PrefabHash"] ?? 0), mode: konst(4) });
        return { k: "scalar", ty: NUM, op: vref(dst) };
      }
      this.logicType(dev, name, span, "read");
      return { k: "batchProp", dev, prop: name };
    }
    if (name === "present") {
      if (dev.binding.k !== "pin") {
        throw new CompileError("'.present' is only available for pin devices", span);
      }
      this.presenceChecked.add(bindingKey(dev.binding));
      const dst = this.fresh();
      this.emit({ k: "devSet", dst, dev: this.deviceRef(dev) });
      return { k: "scalar", ty: BOOL, op: vref(dst) };
    }
    const prop = this.logicType(dev, name, span, "read");
    const dst = this.fresh();
    this.emit({ k: "load", dst, dev: this.deviceRef(dev), prop: konst(prop) });
    return { k: "scalar", ty: this.propType(name), op: vref(dst) };
  }

  private slotField(dev: DeviceVal, slot: Operand, name: string, span: Span): CVal {
    const prop = game.logicSlotTypes[name];
    if (prop === undefined) {
      throw new CompileError(`'${name}' is not a slot logic type`, span);
    }
    if (dev.binding.k === "batch") {
      return { k: "batchProp", dev, prop: name, slot };
    }
    const dst = this.fresh();
    this.emit({ k: "loadSlot", dst, dev: this.deviceRef(dev), slot, prop: konst(prop) });
    return { k: "scalar", ty: this.slotPropType(name), op: vref(dst) };
  }

  private batchRead(target: { dev: DeviceVal; prop: string; slot?: Operand }, modeName: string, span: Span): CVal {
    const mode = BATCH_MODES[modeName];
    if (mode === undefined) {
      throw new CompileError(`batch reads need .avg, .sum, .min or .max, found '.${modeName}'`, span);
    }
    const dst = this.fresh();
    if (target.slot) {
      const prop = game.logicSlotTypes[target.prop] ?? 0;
      this.emit({ k: "loadBatchSlot", dst, batch: this.batchRef(target.dev), slot: target.slot, prop: konst(prop), mode: konst(mode) });
      return { k: "scalar", ty: NUM, op: vref(dst) };
    }
    const prop = game.logicTypes[target.prop] ?? 0;
    this.emit({ k: "loadBatch", dst, batch: this.batchRef(target.dev), prop: konst(prop), mode: konst(mode) });
    return { k: "scalar", ty: NUM, op: vref(dst) };
  }

  private call(expr: Extract<Expr, { k: "call" }>, env: Env, tail: Cont | undefined): CVal {
    if (expr.callee.k === "field" && (expr.callee.name === "slot" || expr.callee.name === "mem")) {
      const target = this.value(expr.callee.target, env);
      if (target.k === "device") {
        const [arg] = expr.args;
        if (!arg || expr.args.length !== 1) {
          throw new CompileError(`.${expr.callee.name}(...) takes one index`, expr.span);
        }
        const index = this.numeric(arg, env, "index");
        if (expr.callee.name === "slot") {
          return { k: "slotRef", dev: target, slot: index };
        }
        const dst = this.fresh();
        this.emit({ k: "get", dst, dev: this.deviceRef(target), addr: index });
        return { k: "scalar", ty: NUM, op: vref(dst) };
      }
    }
    const callee = this.value(expr.callee, env);
    if (callee.k === "builtin") {
      return this.builtin(callee.name, expr.args, env, expr.span);
    }
    if (callee.k !== "fn") {
      throw new CompileError(`${describeValue(callee)} is not callable`, expr.span);
    }
    const args = expr.args.map((a) => this.value(a, env));
    if (args.some((a) => a.k === "never")) {
      return { k: "never" };
    }
    const calleeScope = scopeOf(callee.env);
    const callerFile = scopeOf(env).file;
    const invoke = (cont: Cont): void => {
      if (calleeScope.file === undefined || calleeScope.file === callerFile) {
        this.callFunction(callee, args, cont, expr.span);
        return;
      }
      try {
        this.callFunction(callee, args, cont, expr.span);
      } catch (e) {
        if (e instanceof CompileError && e.span?.file !== callerFile) {
          throw new CompileError(`in ${calleeScope.name}.${callee.decl.name}: ${e.message}`, expr.span);
        }
        throw e;
      }
    };
    if (tail) {
      invoke(tail);
      return { k: "never" };
    }
    const cont = this.newCont();
    invoke(cont);
    return this.resume(cont);
  }

  private newCont(): Cont {
    return { id: ++this.contCounter, halt: false };
  }

  private resume(cont: Cont): CVal {
    if (!cont.join || !cont.shape) {
      this.cur = undefined;
      return { k: "never" };
    }
    this.cur = cont.join;
    const params = cont.join.params;
    return rebuild(cont.shape, params);
  }

  private callFunction(fn: Extract<CVal, { k: "fn" }>, args: CVal[], cont: Cont, span: Span): void {
    const decl = fn.decl;
    const fullArgs = [...args];
    for (let n = args.length; n < decl.params.length; ++n) {
      const param = decl.params[n];
      if (!param?.init) {
        throw new CompileError(`${decl.name} expects ${decl.params.length} arguments, got ${args.length}`, span);
      }
      fullArgs.push(this.value(param.init, fn.env));
    }
    if (fullArgs.length > decl.params.length) {
      throw new CompileError(`${decl.name} expects ${decl.params.length} arguments, got ${args.length}`, span);
    }
    decl.params.forEach((param, n) => {
      const arg = fullArgs[n];
      if (param.type && arg) {
        this.checkType(param.type, arg, `argument '${param.name}' of ${decl.name}`);
      }
    });
    const activeCont = this.active.get(fn.id);
    if (activeCont !== undefined && activeCont !== cont.id) {
      throw new CompileError(`recursive call to '${decl.name}' is not in tail position; only tail calls (loops) are allowed`, span);
    }
    const shapes = fullArgs.map((a) => shapeOf(a));
    const key = `${fn.id}|${cont.id}|${shapes.map(shapeKey).join(",")}`;
    const dynamic = fullArgs.flatMap(flatten);
    const existing = this.memo.get(key);
    if (existing) {
      this.terminate({ k: "jump", edge: { block: existing.entry.id, args: dynamic } });
      return;
    }
    const params = dynamic.map(() => this.fresh());
    const entry = this.func.newBlock(params);
    this.memo.set(key, { entry, params: params.length });
    this.terminate({ k: "jump", edge: { block: entry.id, args: dynamic } });
    this.cur = entry;
    const scope: Env = { vars: new Map(), parent: fn.env };
    let cursor = 0;
    decl.params.forEach((param, n) => {
      const shape = shapes[n];
      if (!shape) {
        return;
      }
      const rebuilt = rebuild(shape, params.slice(cursor));
      cursor += countScalars(shape);
      scope.vars.set(param.name, rebuilt);
    });
    const previous = this.active.get(fn.id);
    this.active.set(fn.id, cont.id);
    const result = this.expr(decl.body, scope, cont);
    this.deliver(cont, result, decl.span);
    if (previous === undefined) {
      this.active.delete(fn.id);
    } else {
      this.active.set(fn.id, previous);
    }
  }

  private checkFunctionType(type: Extract<TypeExpr, { k: "fn" }>, value: CVal, what: string): void {
    const arity = type.params.length;
    if (value.k === "builtin") {
      const fixed = UNARY_BUILTINS.has(value.name) ? 1 : BINARY_BUILTINS.has(value.name) ? 2 : TERNARY_BUILTINS.has(value.name) ? 3 : undefined;
      if (fixed !== undefined && fixed !== arity) {
        throw new CompileError(`${what} must take ${arity} argument${arity === 1 ? "" : "s"}, but ${value.name} takes ${fixed}`, type.span);
      }
      return;
    }
    if (value.k !== "fn") {
      throw new CompileError(`${what} must be a function, found ${describeValue(value)}`, type.span);
    }
    const required = value.decl.params.filter((p) => !p.init).length;
    if (arity < required || arity > value.decl.params.length) {
      throw new CompileError(`${what} must take ${arity} argument${arity === 1 ? "" : "s"}, but ${value.decl.name} takes ${required === value.decl.params.length ? required : `${required} to ${value.decl.params.length}`}`, type.span);
    }
  }

  private checkType(type: TypeExpr, value: CVal, what: string): void {
    if (value.k === "never") {
      return;
    }
    if (type.k === "tuple") {
      if (value.k !== "tuple" || value.items.length !== type.items.length) {
        throw new CompileError(`${what} must be a ${type.items.length}-tuple, found ${describeValue(value)}`, type.span);
      }
      type.items.forEach((t, n) => {
        const item = value.items[n];
        if (item) {
          this.checkType(t, item, what);
        }
      });
      return;
    }
    if (type.k === "fn") {
      this.checkFunctionType(type, value, what);
      return;
    }
    const name = type.name;
    if (name === "num") {
      if (value.k !== "scalar" || value.ty.k === "enum") {
        throw new CompileError(`${what} must be num, found ${describeValue(value)}`, type.span);
      }
      return;
    }
    if (name === "bool") {
      if (value.k !== "scalar" || value.ty.k !== "bool") {
        throw new CompileError(`${what} must be bool, found ${describeValue(value)}`, type.span);
      }
      return;
    }
    if (this.enums.has(name) || game.enums[name]) {
      if (value.k !== "scalar" || value.ty.k !== "enum" || value.ty.name !== name) {
        throw new CompileError(`${what} must be ${name}, found ${describeValue(value)}`, type.span);
      }
      return;
    }
    if (name === "fn") {
      if (value.k !== "fn" && value.k !== "builtin") {
        throw new CompileError(`${what} must be a function, found ${describeValue(value)}`, type.span);
      }
      return;
    }
    if (name === "Device") {
      if (value.k !== "device") {
        throw new CompileError(`${what} must be a device, found ${describeValue(value)}`, type.span);
      }
      return;
    }
    const info = deviceTypes.get(name);
    if (info) {
      if (value.k !== "device" || value.info.prefab !== info.prefab) {
        throw new CompileError(`${what} must be a ${name} device, found ${describeValue(value)}`, type.span);
      }
      return;
    }
    throw new CompileError(`unknown type '${name}'`, type.span);
  }

  private terminate(term: Block["term"]): void {
    if (this.cur) {
      this.cur.term = term;
      this.cur = undefined;
    }
  }

  private deliver(cont: Cont, value: CVal, span: Span): void {
    if (!this.cur || value.k === "never") {
      return;
    }
    if (cont.halt) {
      this.terminate({ k: "halt" });
      return;
    }
    const shape = shapeOf(value);
    const args = flatten(value);
    if (!cont.shape || !cont.join) {
      const params = args.map(() => this.fresh());
      cont.join = this.func.newBlock(params);
      cont.shape = renumber(shape);
    } else {
      cont.shape = unify(cont.shape, shape, span);
    }
    this.terminate({ k: "jump", edge: { block: cont.join.id, args } });
  }

  private block(expr: Extract<Expr, { k: "block" }>, env: Env, tail: Cont | undefined): CVal {
    let scope: Env = { vars: new Map(), parent: env };
    for (const stmt of expr.stmts) {
      if (!this.cur) {
        return { k: "never" };
      }
      scope = this.stmt(stmt, scope);
    }
    if (!this.cur) {
      return { k: "never" };
    }
    return expr.result ? this.expr(expr.result, scope, tail) : { k: "unit" };
  }

  private stmt(stmt: Stmt, env: Env): Env {
    switch (stmt.k) {
      case "let": {
        const value = this.value(stmt.value, env);
        const scope: Env = { vars: new Map(), parent: env };
        this.bindPattern(stmt.pattern, value, scope);
        return scope;
      }
      case "assign":
        this.assign(stmt.target, stmt.value, env);
        return env;
      case "yield":
        this.emit({ k: "yield" });
        return env;
      case "sleep":
        this.emit({ k: "sleep", seconds: this.numeric(stmt.seconds, env, "sleep duration") });
        return env;
      case "halt":
        this.terminate({ k: "halt" });
        return env;
      case "wait": {
        const loop = this.func.newBlock();
        this.terminate({ k: "jump", edge: { block: loop.id, args: [] } });
        this.cur = loop;
        const cond = this.boolean(stmt.cond, env, "wait condition");
        const pause = this.func.newBlock();
        const done = this.func.newBlock();
        this.terminate({ k: "branch", cond, then: { block: done.id, args: [] }, else: { block: pause.id, args: [] } });
        pause.insts.push({ k: "yield" });
        pause.term = { k: "jump", edge: { block: loop.id, args: [] } };
        this.cur = done;
        return env;
      }
      case "expr":
        this.value(stmt.expr, env);
        return env;
    }
  }

  private bindPattern(pattern: Pattern, value: CVal, scope: Env): void {
    switch (pattern.k) {
      case "wild":
        return;
      case "name":
        scope.vars.set(pattern.name, value);
        return;
      case "tuple":
        if (value.k !== "tuple" || value.items.length !== pattern.items.length) {
          throw new CompileError(`cannot destructure ${describeValue(value)} into ${pattern.items.length} values`, pattern.span);
        }
        pattern.items.forEach((p, n) => {
          const item = value.items[n];
          if (item) {
            this.bindPattern(p, item, scope);
          }
        });
        return;
      default:
        throw new CompileError("only names, '_' and tuples can be bound with let", pattern.span);
    }
  }

  private assign(target: Expr, valueExpr: Expr, env: Env): void {
    if (target.k === "call" && target.callee.k === "field" && target.callee.name === "mem") {
      const dev = this.value(target.callee.target, env);
      const [arg] = target.args;
      if (dev.k !== "device" || !arg) {
        throw new CompileError("memory writes look like dev.mem(index) <- value", target.span);
      }
      const addr = this.numeric(arg, env, "memory address");
      const value = this.numeric(valueExpr, env, "memory value");
      this.emit({ k: "put", dev: this.deviceRef(dev), addr, value });
      return;
    }
    if (target.k !== "field") {
      throw new CompileError("can only assign to device properties like light.On <- true", target.span);
    }
    const owner = this.value(target.target, env);
    if (owner.k === "slotRef") {
      const prop = game.logicSlotTypes[target.name];
      if (prop === undefined) {
        throw new CompileError(`'${target.name}' is not a slot logic type`, target.span);
      }
      const value = this.storeValue(valueExpr, env, this.slotPropType(target.name), target.name);
      if (owner.dev.binding.k === "batch") {
        this.emit({ k: "storeBatchSlot", batch: this.batchRef(owner.dev), slot: owner.slot, prop: konst(prop), value });
      } else {
        this.emit({ k: "storeSlot", dev: this.deviceRef(owner.dev), slot: owner.slot, prop: konst(prop), value });
      }
      return;
    }
    if (owner.k !== "device") {
      throw new CompileError(`cannot assign to a field of ${describeValue(owner)}`, target.span);
    }
    const prop = this.logicType(owner, target.name, target.span, "write");
    const value = this.storeValue(valueExpr, env, this.propType(target.name), target.name);
    if (owner.binding.k === "batch") {
      this.emit({ k: "storeBatch", batch: this.batchRef(owner), prop: konst(prop), value });
    } else {
      this.emit({ k: "store", dev: this.deviceRef(owner), prop: konst(prop), value });
    }
  }

  private storeValue(expr: Expr, env: Env, ty: Scalar, prop: string): Operand {
    const v = this.scalarOf(expr, env, `value for ${prop}`);
    if (ty.k === "enum" && v.ty.k === "enum" && v.ty.name !== ty.name) {
      throw new CompileError(`${prop} expects ${ty.name}, found ${v.ty.name}`, expr.span);
    }
    if (ty.k !== "enum" && v.ty.k === "enum") {
      throw new CompileError(`${prop} expects ${scalarName(ty)}, found enum ${v.ty.name}; use num(...)`, expr.span);
    }
    return v.op;
  }

  private unary(expr: Extract<Expr, { k: "unary" }>, env: Env): CVal {
    switch (expr.op) {
      case "-":
        return { k: "scalar", ty: NUM, op: this.op("sub", [konst(0), this.numeric(expr.operand, env, "operand of -")]) };
      case "~":
        return { k: "scalar", ty: NUM, op: this.op("not", [this.numeric(expr.operand, env, "operand of ~")]) };
      case "not":
        return { k: "scalar", ty: BOOL, op: this.op("seqz", [this.boolean(expr.operand, env, "operand of not")]) };
      default:
        throw new CompileError(`unknown operator ${expr.op}`, expr.span);
    }
  }

  private binary(expr: Extract<Expr, { k: "binary" }>, env: Env): CVal {
    const { op } = expr;
    if (op === "and" || op === "or") {
      return this.logical(expr, env);
    }
    const arith = ARITH[op];
    if (arith) {
      const a = this.numeric(expr.left, env, `left side of ${op}`);
      const b = this.numeric(expr.right, env, `right side of ${op}`);
      return { k: "scalar", ty: NUM, op: this.op(arith, [a, b]) };
    }
    const bitwise = BITWISE[op];
    if (bitwise) {
      const a = this.numeric(expr.left, env, `left side of ${op}`);
      const b = this.numeric(expr.right, env, `right side of ${op}`);
      return { k: "scalar", ty: NUM, op: this.op(bitwise, [a, b]) };
    }
    const compare = COMPARE[op];
    if (compare) {
      const a = this.scalarOf(expr.left, env, `left side of ${op}`);
      const b = this.scalarOf(expr.right, env, `right side of ${op}`);
      if (op !== "==" && op !== "!=") {
        if (a.ty.k === "enum" || b.ty.k === "enum") {
          throw new CompileError(`enums can only be compared with == and !=`, expr.span);
        }
      } else if ((a.ty.k === "enum" || b.ty.k === "enum") && scalarName(a.ty) !== scalarName(b.ty)) {
        throw new CompileError(`cannot compare ${scalarName(a.ty)} with ${scalarName(b.ty)}`, expr.span);
      }
      return { k: "scalar", ty: BOOL, op: this.op(compare, [a.op, b.op]) };
    }
    throw new CompileError(`unknown operator ${op}`, expr.span);
  }

  private logical(expr: Extract<Expr, { k: "binary" }>, env: Env): CVal {
    const a = this.boolean(expr.left, env, `left side of ${expr.op}`);
    if (a.k === "c") {
      const decided = expr.op === "and" ? a.v === 0 : a.v !== 0;
      if (decided) {
        return { k: "scalar", ty: BOOL, op: konst(expr.op === "and" ? 0 : 1) };
      }
      return { k: "scalar", ty: BOOL, op: this.boolean(expr.right, env, `right side of ${expr.op}`) };
    }
    if (isSimple(expr.right)) {
      const b = this.boolean(expr.right, env, `right side of ${expr.op}`);
      return { k: "scalar", ty: BOOL, op: this.op(expr.op, [a, b]) };
    }
    const rhs = this.func.newBlock();
    const join = this.func.newBlock([this.fresh()]);
    const short = konst(expr.op === "and" ? 0 : 1);
    this.terminate({
      k: "branch",
      cond: a,
      then: expr.op === "and" ? { block: rhs.id, args: [] } : { block: join.id, args: [short] },
      else: expr.op === "and" ? { block: join.id, args: [short] } : { block: rhs.id, args: [] },
    });
    this.cur = rhs;
    const b = this.boolean(expr.right, env, `right side of ${expr.op}`);
    this.terminate({ k: "jump", edge: { block: join.id, args: [b] } });
    this.cur = join;
    return { k: "scalar", ty: BOOL, op: vref(join.params[0] ?? 0) };
  }

  private ifExpr(expr: Extract<Expr, { k: "if" }>, env: Env, tail: Cont | undefined): CVal {
    const cond = this.boolean(expr.cond, env, "if condition");
    if (cond.k === "c") {
      const chosen = cond.v !== 0 ? expr.then : expr.else;
      return chosen ? this.expr(chosen, env, tail) : { k: "unit" };
    }
    const cont = tail ?? this.newCont();
    const thenBlock = this.func.newBlock();
    const elseBlock = this.func.newBlock();
    this.terminate({ k: "branch", cond, then: { block: thenBlock.id, args: [] }, else: { block: elseBlock.id, args: [] } });
    this.cur = thenBlock;
    this.deliver(cont, this.expr(expr.then, env, cont), expr.span);
    this.cur = elseBlock;
    this.deliver(cont, expr.else ? this.expr(expr.else, env, cont) : { k: "unit" }, expr.span);
    return tail ? { k: "never" } : this.resume(cont);
  }

  private match(expr: Extract<Expr, { k: "match" }>, env: Env, tail: Cont | undefined): CVal {
    const subject = this.value(expr.subject, env);
    if (subject.k === "never") {
      return subject;
    }
    this.checkExhaustive(subject, expr.arms, expr.span, env);
    const cont = tail ?? this.newCont();
    expr.arms.forEach((arm, n) => {
      if (!this.cur) {
        return;
      }
      const scope: Env = { vars: new Map(), parent: env };
      const cond = this.guardTest(this.patternTest(arm.pattern, subject, scope, arm), arm, scope);
      if (cond.k === "c" && cond.v === 0) {
        return;
      }
      const lastUnguarded = n === expr.arms.length - 1 && !arm.guard;
      if ((cond.k === "c" && cond.v !== 0) || lastUnguarded) {
        this.deliver(cont, this.expr(arm.body, scope, cont), arm.span);
        this.cur = undefined;
        return;
      }
      const body = this.func.newBlock();
      const rest = this.func.newBlock();
      this.terminate({ k: "branch", cond, then: { block: body.id, args: [] }, else: { block: rest.id, args: [] } });
      this.cur = body;
      this.deliver(cont, this.expr(arm.body, scope, cont), arm.span);
      this.cur = rest;
    });
    this.terminate({ k: "halt" });
    return tail ? { k: "never" } : this.resume(cont);
  }

  private guardTest(test: Operand, arm: MatchArm, scope: Env): Operand {
    if (!arm.guard) {
      return test;
    }
    if (test.k === "c") {
      return test.v === 0 ? test : this.boolean(arm.guard, scope, "match guard");
    }
    if (isSimple(arm.guard)) {
      return this.op("and", [test, this.boolean(arm.guard, scope, "match guard")]);
    }
    throw new CompileError("guards with function calls are not supported on non-trivial patterns", arm.span);
  }

  private checkExhaustive(subject: CVal, arms: MatchArm[], span: Span, env: Env): void {
    const unguarded = arms.filter((a) => !a.guard).map((a) => a.pattern);
    const irrefutable = (p: Pattern): boolean => p.k === "wild" || (p.k === "name" && !this.isVariantName(p.name, subject) && !this.constantPattern(p.name, env)) || (p.k === "or" && p.alts.some(irrefutable)) || (p.k === "tuple" && p.items.every(irrefutable));
    if (unguarded.some(irrefutable)) {
      return;
    }
    if (subject.k === "scalar" && subject.ty.k === "enum") {
      const enumName = subject.ty.name;
      const covered = new Set<number>();
      const collect = (p: Pattern): void => {
        if (p.k === "or") {
          p.alts.forEach(collect);
        } else if (p.k === "name" || p.k === "qualified") {
          covered.add(this.enumVariant(enumName, p.name, p.span));
        }
      };
      unguarded.forEach(collect);
      const missing = this.enumVariants(enumName).filter((v) => !covered.has(v));
      if (missing.length > 0) {
        const table = this.enums.get(enumName)?.variants ?? new Map(Object.entries(game.enums[enumName] ?? {}));
        const names = [...table].filter(([, v]) => missing.includes(v)).map(([name]) => name);
        throw new CompileError(`match on ${enumName} is missing ${names.join(", ")}`, span);
      }
      return;
    }
    if (subject.k === "scalar" && subject.ty.k === "bool") {
      const values = new Set<boolean>();
      const collect = (p: Pattern): void => {
        if (p.k === "or") {
          p.alts.forEach(collect);
        } else if (p.k === "bool") {
          values.add(p.value);
        }
      };
      unguarded.forEach(collect);
      if (values.size === 2) {
        return;
      }
    }
    throw new CompileError("match is not exhaustive, add a '_ =>' arm", span);
  }

  private constantPattern(name: string, env: Env): { expr: Expr; scope: ModuleScope } | undefined {
    return this.lookup(env, name) ? undefined : scopeOf(env).consts.get(name);
  }

  private isVariantName(name: string, subject: CVal): boolean {
    if (subject.k !== "scalar" || subject.ty.k !== "enum") {
      return false;
    }
    const enumName = subject.ty.name;
    const user = this.enums.get(enumName);
    return user ? user.variants.has(name) : game.enums[enumName]?.[name] !== undefined;
  }

  private patternTest(pattern: Pattern, subject: CVal, scope: Env, arm: MatchArm): Operand {
    switch (pattern.k) {
      case "wild":
        return konst(1);
      case "name":
        if (this.isVariantName(pattern.name, subject) && subject.k === "scalar" && subject.ty.k === "enum") {
          return this.op("seq", [subject.op, konst(this.enumVariant(subject.ty.name, pattern.name, pattern.span))]);
        }
        {
          const constant = this.constantPattern(pattern.name, scope);
          if (constant) {
            const value = this.constant(pattern.name, constant.expr, constant.scope, pattern.span);
            if (subject.k !== "scalar" || subject.ty.k !== value.ty.k) {
              throw new CompileError(`constant pattern ${pattern.name} does not match ${describeValue(subject)}`, pattern.span);
            }
            return this.op("seq", [subject.op, value.op]);
          }
        }
        scope.vars.set(pattern.name, subject);
        return konst(1);
      case "qualified": {
        if (subject.k !== "scalar" || subject.ty.k !== "enum" || subject.ty.name !== pattern.type) {
          throw new CompileError(`pattern ${pattern.type}.${pattern.name} does not match ${describeValue(subject)}`, pattern.span);
        }
        return this.op("seq", [subject.op, konst(this.enumVariant(pattern.type, pattern.name, pattern.span))]);
      }
      case "num":
        if (subject.k !== "scalar" || subject.ty.k === "enum") {
          throw new CompileError(`number pattern on ${describeValue(subject)}`, pattern.span);
        }
        return this.op("seq", [subject.op, konst(pattern.value)]);
      case "bool":
        if (subject.k !== "scalar" || subject.ty.k !== "bool") {
          throw new CompileError(`bool pattern on ${describeValue(subject)}`, pattern.span);
        }
        return pattern.value ? subject.op : this.op("seqz", [subject.op]);
      case "range": {
        if (subject.k !== "scalar" || subject.ty.k === "enum") {
          throw new CompileError(`range pattern on ${describeValue(subject)}`, pattern.span);
        }
        const lo = this.op("sge", [subject.op, konst(pattern.lo)]);
        const hi = this.op(pattern.inclusive ? "sle" : "slt", [subject.op, konst(pattern.hi)]);
        return this.op("and", [lo, hi]);
      }
      case "or": {
        const tests = pattern.alts.map((p) => this.patternTest(p, subject, scope, arm));
        return tests.slice(1).reduce((acc, t) => this.op("or", [acc, t]), tests[0] ?? konst(0));
      }
      case "tuple": {
        if (subject.k !== "tuple" || subject.items.length !== pattern.items.length) {
          throw new CompileError(`tuple pattern on ${describeValue(subject)}`, pattern.span);
        }
        const tests = pattern.items.map((p, n) => {
          const item = subject.items[n];
          return item ? this.patternTest(p, item, scope, arm) : konst(0);
        });
        return tests.slice(1).reduce((acc, t) => this.op("and", [acc, t]), tests[0] ?? konst(1));
      }
    }
  }

  private builtin(name: string, argExprs: Expr[], env: Env, span: Span): CVal {
    const arity = (n: number): void => {
      if (argExprs.length !== n) {
        throw new CompileError(`${name} expects ${n} argument${n === 1 ? "" : "s"}, got ${argExprs.length}`, span);
      }
    };
    const nums = (): Operand[] => argExprs.map((e, n) => this.numeric(e, env, `argument ${n + 1} of ${name}`));
    if (UNARY_BUILTINS.has(name)) {
      arity(1);
      return { k: "scalar", ty: NUM, op: this.op(name, nums()) };
    }
    if (BINARY_BUILTINS.has(name)) {
      arity(2);
      return { k: "scalar", ty: NUM, op: this.op(name, nums()) };
    }
    if (TERNARY_BUILTINS.has(name)) {
      arity(3);
      return { k: "scalar", ty: NUM, op: this.op(name, nums()) };
    }
    const stringArg = (): string => {
      const [arg] = argExprs;
      if (argExprs.length !== 1 || arg?.k !== "str") {
        throw new CompileError(`${name} expects one string literal`, span);
      }
      return arg.value;
    };
    switch (name) {
      case "min":
      case "max": {
        if (argExprs.length < 2) {
          throw new CompileError(`${name} expects at least 2 arguments`, span);
        }
        const values = nums();
        return { k: "scalar", ty: NUM, op: values.slice(1).reduce((acc, v) => this.op(name, [acc, v]), values[0] ?? konst(0)) };
      }
      case "isnan":
        arity(1);
        return { k: "scalar", ty: BOOL, op: this.op("snan", nums()) };
      case "approx": {
        if (argExprs.length !== 3) {
          throw new CompileError("approx expects (a, b, relativeTolerance)", span);
        }
        return { k: "scalar", ty: BOOL, op: this.op("sap", nums()) };
      }
      case "rand": {
        arity(0);
        const dst = this.fresh();
        this.emit({ k: "rand", dst });
        return { k: "scalar", ty: NUM, op: vref(dst) };
      }
      case "num": {
        arity(1);
        const [arg] = argExprs;
        if (!arg) {
          throw new CompileError("num expects one argument", span);
        }
        const converted = this.scalarOf(arg, env, "argument of num");
        if (converted.ty.k === "enum") {
          this.observedEnums.add(converted.ty.name);
        }
        return { k: "scalar", ty: NUM, op: converted.op };
      }
      case "bits":
        arity(3);
        return { k: "scalar", ty: NUM, op: this.op("ext", nums()) };
      case "hash": {
        const text = stringArg();
        return { k: "scalar", ty: NUM, op: konst(lookupPrefabHash(text) ?? prefabHash(text)) };
      }
      case "str":
        return { k: "scalar", ty: NUM, op: konst(packAscii6(stringArg())) };
      default:
        throw new CompileError(`unknown builtin ${name}`, span);
    }
  }
}

const isSimple = (expr: Expr): boolean => {
  switch (expr.k) {
    case "num":
    case "bool":
    case "str":
    case "name":
      return true;
    case "field":
      return isSimple(expr.target);
    case "unary":
      return isSimple(expr.operand);
    case "binary":
      return isSimple(expr.left) && isSimple(expr.right);
    case "call":
      return expr.callee.k === "name" && ["abs", "min", "max", "sqrt", "round", "floor", "ceil", "trunc", "clamp", "isnan", "approx", "num", "sgn", "lerp"].includes(expr.callee.name) && expr.args.every(isSimple);
    case "tuple":
      return expr.items.every(isSimple);
    default:
      return false;
  }
};

const shapeOf = (value: CVal): Shape => {
  switch (value.k) {
    case "scalar":
      return { k: "scalar", ty: value.ty, index: 0 };
    case "tuple":
      return { k: "tuple", items: value.items.map(shapeOf) };
    case "unit":
    case "never":
      return { k: "unit" };
    default: {
      const key = staticKey(value);
      if (!key) {
        throw new CompileError(`cannot pass ${describeValue(value)} around`);
      }
      return { k: "static", value, key };
    }
  }
};

const shapeKey = (shape: Shape): string => {
  switch (shape.k) {
    case "scalar":
      return "s";
    case "static":
      return shape.key;
    case "tuple":
      return `(${shape.items.map(shapeKey).join(",")})`;
    case "unit":
      return "u";
  }
};

const flatten = (value: CVal): Operand[] => {
  switch (value.k) {
    case "scalar":
      return [value.op];
    case "tuple":
      return value.items.flatMap(flatten);
    default:
      return [];
  }
};

const countScalars = (shape: Shape): number => {
  switch (shape.k) {
    case "scalar":
      return 1;
    case "tuple":
      return shape.items.reduce((acc, s) => acc + countScalars(s), 0);
    default:
      return 0;
  }
};

const renumber = (shape: Shape): Shape => {
  let counter = -1;
  const walk = (s: Shape): Shape => {
    switch (s.k) {
      case "scalar":
        ++counter;
        return { ...s, index: counter };
      case "tuple":
        return { k: "tuple", items: s.items.map(walk) };
      default:
        return s;
    }
  };
  return walk(shape);
};

const rebuild = (shape: Shape, params: number[]): CVal => {
  const numbered = renumber(shape);
  const walk = (s: Shape): CVal => {
    switch (s.k) {
      case "scalar":
        return { k: "scalar", ty: s.ty, op: vref(params[s.index] ?? -1) };
      case "tuple":
        return { k: "tuple", items: s.items.map(walk) };
      case "static":
        return s.value;
      case "unit":
        return { k: "unit" };
    }
  };
  return walk(numbered);
};

const unify = (a: Shape, b: Shape, span: Span): Shape => {
  if (a.k === "scalar" && b.k === "scalar") {
    if (a.ty.k === "enum" || b.ty.k === "enum") {
      if (scalarName(a.ty) !== scalarName(b.ty)) {
        throw new CompileError(`branches produce ${scalarName(a.ty)} and ${scalarName(b.ty)}`, span);
      }
      return a;
    }
    return a.ty.k === b.ty.k ? a : { ...a, ty: NUM };
  }
  if (a.k === "tuple" && b.k === "tuple" && a.items.length === b.items.length) {
    return { k: "tuple", items: a.items.map((item, n) => unify(item, b.items[n] ?? item, span)) };
  }
  if (a.k === "static" && b.k === "static" && a.key === b.key) {
    return a;
  }
  if (a.k === "unit" && b.k === "unit") {
    return a;
  }
  throw new CompileError("branches produce incompatible values", span);
};

const editDistance = (a: string, b: string): number => {
  const row = Array.from({ length: b.length + 1 }, (_, n) => n);
  for (let n = 1; n <= a.length; ++n) {
    let previous = row[0] ?? 0;
    row[0] = n;
    for (let m = 1; m <= b.length; ++m) {
      const current = row[m] ?? 0;
      row[m] = Math.min((row[m] ?? 0) + 1, (row[m - 1] ?? 0) + 1, previous + (a[n - 1] === b[m - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length] ?? 0;
};
