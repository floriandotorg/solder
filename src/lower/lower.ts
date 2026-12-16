import { deviceTypes, game, housingType, logicTypeId, lookupPrefabHash, readFact, shortName, textHash, writeLimits, type DeviceInfo } from "../game";
import { packAscii6, pureOps } from "../ic10/semantics";
import { CompileError, type Expr, type Item, type MatchArm, type Param, type Pattern, type Program, type Span, type Stmt, type TypeExpr } from "../lang/ast";
import { Func, konst, vref, type Block, type BatchRef, type DeviceRef, type Inst, type Operand } from "../ir/ir";
import { experimental } from "../level";
import { stdModules } from "../std";
import { parse } from "../lang/parser";
import { BOOL, NUM, bindingKey, describeValue, scalarName, scopeOf, staticKey, type CVal, type Cont, type DeviceVal, type Env, type FnLike, type FnVal, type ModuleScope, type Scalar, type Shape, type StructDef } from "./values";

const ARRAY_METHODS = new Set(["map", "filter", "forEach", "fold", "reduce", "sum", "product", "min", "max", "average", "count", "any", "all", "none", "contains", "indexOf", "find", "first", "last", "reverse", "take", "drop", "append", "prepend", "concat", "set", "zip", "withIndex", "sort"]);
const BOOL_PROPS = new Set(["On", "Open", "Lock", "Activate", "Power", "Error"]);
const ENUM_PROPS: Record<string, string> = { Color: "Color" };
const SLOT_BOOL_PROPS = new Set(["Occupied", "On", "Open", "Lock"]);
const SLOT_ENUM_PROPS: Record<string, string> = { Class: "SlotClass", SortingClass: "SortingClass" };
const BATCH_MODES: Record<string, number> = { avg: 0, average: 0, sum: 1, min: 2, minimum: 2, max: 3, maximum: 3 };
const UNARY_BUILTINS = new Set(["abs", "sqrt", "round", "trunc", "ceil", "floor", "exp", "log", "sin", "cos", "tan", "asin", "acos", "atan", "sgn"]);
const BINARY_BUILTINS = new Set(["pow", "atan2"]);
const TERNARY_BUILTINS = new Set(["lerp", "clamp"]);
const CURRY_ARITY: Record<string, number> = { min: 2, max: 2, approx: 3, bits: 3, isnan: 1, pow: 2, atan2: 2 };
const OTHER_BUILTINS = new Set(["min", "max", "isnan", "approx", "rand", "num", "bits", "hash", "str", "range", "repeat"]);
const OPERATOR_METHODS: Record<string, string> = { "+": "add", "-": "sub", "*": "mul", "/": "div", "%": "mod", "**": "pow" };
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
  const scope: ModuleScope = { name, file, env: { vars: new Map() }, consts: new Map(), structs: new Map(), exports: new Set() };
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

type BindingVisitor = (span: Span, value: CVal) => void;

export const inspectBindings = (program: Program, visit: BindingVisitor): void => {
  new Lowerer(program, undefined, visit).inspect();
};

class Lowerer {
  private readonly func = new Func();
  private cur: Block | undefined;
  private readonly mainScope: ModuleScope = createScope("program");
  private readonly globals: Env = this.mainScope.env;
  private readonly modules = new Map<string, ModuleScope | "loading">();
  private readonly enums = new Map<string, UserEnum>();
  private readonly bareVariants = new Map<string, { enumName: string; value: number }[]>();
  private readonly constCache = new Map<Expr, CVal>();
  private readonly constActive = new Set<Expr>();
  private readonly memo = new Map<string, { entry: Block; params: number }>();
  private readonly active = new Map<number, number>();
  private readonly devices: DeviceVal[] = [];
  private readonly deviceSlots = new Map<string, string>();
  private readonly prefabTypes = new Map<string, DeviceInfo>();
  private readonly presenceChecked = new Set<string>();
  private contCounter = 0;
  private fnCounter = -1;
  private readonly fnIds = new Map<object, number>();
  private readonly haltCont: Cont = { id: 0, halt: true };

  private readonly observedEnums = new Set<string>();

  constructor(
    private readonly program: Program,
    private readonly encoding?: EnumEncoding,
    private readonly visitBinding?: BindingVisitor,
  ) {}

  inspect(): void {
    this.declareAll(this.program.items, this.mainScope);
    const attempt = (inspect: () => void): void => {
      try {
        inspect();
      } catch (error) {
        if (!(error instanceof CompileError)) {
          throw error;
        }
      }
    };
    if (this.globals.vars.has("main")) {
      attempt(() => this.lowerMain());
    }
    for (const item of this.program.items) {
      if (item.k === "const") {
        attempt(() => this.visitBinding?.(item.span, this.constant(item.name, item.value, this.mainScope, item.span)));
      }
    }
  }

  run(): LowerResult {
    this.declareAll(this.program.items, this.mainScope);
    return this.lowerMain();
  }

  private lowerMain(): LowerResult {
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

  private declareAll(items: Item[], scope: ModuleScope): void {
    for (const item of items) {
      if (item.k === "prefab") {
        this.declarePrefab(item);
      }
    }
    for (const item of items) {
      if (item.k !== "impl" && item.k !== "prefab") {
        this.declare(item, scope);
      }
    }
    for (const item of items) {
      if (item.k === "impl") {
        this.declareImpl(item, scope);
      }
    }
  }

  private declareImpl(item: Extract<Item, { k: "impl" }>, scope: ModuleScope): void {
    const def = scope.structs.get(item.name);
    if (!def || def.scope !== scope) {
      throw new CompileError(`impl ${item.name}: no struct ${item.name} is declared in this file`, item.span);
    }
    for (const fn of item.fns) {
      if (fn.name === "with" || def.fields.some((f) => f.name === fn.name)) {
        throw new CompileError(`${item.name}.${fn.name} clashes with ${fn.name === "with" ? "the built-in with" : `the field ${fn.name}`}`, fn.span);
      }
      if (def.methods.has(fn.name)) {
        throw new CompileError(`${item.name}.${fn.name} is declared twice`, fn.span);
      }
      fn.params.forEach((p, n) => {
        if (n > 0 && p.name === "self") {
          throw new CompileError("self must be the first parameter of a method", p.span);
        }
      });
      def.methods.set(fn.name, { k: "fn", decl: { ...fn, name: `${item.name}.${fn.name}` }, env: scope.env, id: this.fnId(fn) });
    }
  }

  private declare(item: Item, scope: ModuleScope): void {
    if (item.k === "impl") {
      this.declareImpl(item, scope);
      return;
    }
    if (item.k === "import") {
      this.declareImport(item, scope);
      return;
    }
    if (item.k === "prefab") {
      return;
    }
    const isMain = scope === this.mainScope;
    if (scope.exports.has(item.name) || scope.env.vars.has(item.name) || scope.consts.has(item.name) || scope.structs.has(item.name) || (isMain && this.enums.has(item.name))) {
      throw new CompileError(`'${item.name}' is declared twice`, item.span);
    }
    if (!isMain && (item.k === "enum" || item.k === "device")) {
      throw new CompileError(`library modules cannot declare ${item.k === "enum" ? "enums" : "devices"}`, item.span);
    }
    scope.exports.add(item.name);
    switch (item.k) {
      case "struct": {
        const seen = new Set<string>();
        for (const field of item.fields) {
          if (seen.has(field.name)) {
            throw new CompileError(`struct ${item.name} has two fields named '${field.name}'`, field.span);
          }
          seen.add(field.name);
        }
        scope.structs.set(item.name, { name: item.name, scope, fields: item.fields.map((f) => ({ name: f.name, type: f.type })), methods: new Map(), span: item.span });
        return;
      }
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
            binding = { k: "batch", hash: info.hash, name: item.binding.name === undefined ? undefined : textHash(item.binding.name), nameText: item.binding.name };
            break;
          case "reference": {
            const id = this.constValue(item.binding.id, item.span);
            binding = { k: "ref", id: konst(id) };
            break;
          }
        }
        const device: DeviceVal = { k: "device", info, typeName: item.type, binding, label: item.name };
        this.claimDevice(device, item.span);
        this.devices.push(device);
        this.globals.vars.set(item.name, device);
        return;
      }
    }
  }

  private claimDevice(device: DeviceVal, span: Span): void {
    const { binding, label } = device;
    const id = binding.k === "ref" && binding.id.k === "c" ? binding.id.v : undefined;
    const group = binding.k === "batch" ? `every ${device.typeName}${binding.nameText === undefined ? " on the network" : ` named "${binding.nameText}"`}` : "";
    const key = binding.k === "pin" ? `pin ${binding.pin}` : binding.k === "self" ? "self" : binding.k === "ref" ? `ref ${id ?? label}` : `batch ${device.info.hash} ${binding.name ?? ""}`;
    const other = this.deviceSlots.get(key);
    this.deviceSlots.set(key, label);
    if (other === undefined) {
      return;
    }
    const message =
      binding.k === "pin"
        ? `'${label}' is on pin d${binding.pin}, which '${other}' already uses`
        : binding.k === "self"
          ? `'${label}' is the IC housing (db), which '${other}' already is`
          : binding.k === "ref"
            ? `'${label}' has reference ID ${id}, which '${other}' already uses`
            : `'${label}' means ${group}, like '${other}'`;
    throw new CompileError(message, span);
  }

  private declareImport(item: Extract<Item, { k: "import" }>, scope: ModuleScope): void {
    const [root, moduleName, member, ...rest] = item.path;
    if (root === "std" && moduleName !== undefined && member !== undefined && rest.length === 0 && item.names === undefined) {
      this.declareImport({ k: "import", path: [root, moduleName], names: [{ name: member, alias: item.alias, span: item.span }], span: item.span }, scope);
      return;
    }
    const module = this.loadModule(item.path, item.span);
    const bind = (name: string, span: Span, value: () => void): void => {
      if (scope.env.vars.has(name) || scope.consts.has(name) || scope.structs.has(name) || scope.exports.has(name)) {
        throw new CompileError(`'${name}' is declared twice`, span);
      }
      value();
    };
    const importMember = (member: string, as: string, span: Span): void => {
      const fn = module.exports.has(member) ? module.env.vars.get(member) : undefined;
      const constant = module.exports.has(member) ? module.consts.get(member) : undefined;
      const struct = module.exports.has(member) ? module.structs.get(member) : undefined;
      if (!fn && !constant && !struct) {
        throw new CompileError(this.missingMember(module, member), span);
      }
      bind(as, span, () => {
        if (fn) {
          scope.env.vars.set(as, fn);
        } else if (constant) {
          scope.consts.set(as, constant);
        } else if (struct) {
          scope.structs.set(as, struct);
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
    this.declareAll(parse(source, file).items, scope);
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

  private lookupDevice(name: string): DeviceInfo | undefined {
    return this.prefabTypes.get(name) ?? deviceTypes.get(name);
  }

  private declarePrefab(item: Extract<Item, { k: "prefab" }>): void {
    const hash = item.hash ?? textHash(item.prefab);
    if (!item.logic) {
      return;
    }
    if (this.lookupDevice(item.prefab)) {
      throw new CompileError(`device type ${item.prefab} is already defined`, item.span);
    }
    for (const property of [...item.logic.read, ...item.logic.write]) {
      if (logicTypeId(property) === undefined) {
        throw new CompileError(`${item.prefab}: '${property}' is not a logic type of the game`, item.span);
      }
    }
    const info: DeviceInfo = { prefab: item.prefab, hash, name: item.title, ...item.logic, description: item.doc ?? "" };
    this.prefabTypes.set(item.prefab, info);
    const short = shortName(item.prefab);
    if (!this.lookupDevice(short)) {
      this.prefabTypes.set(short, info);
    }
  }

  private deviceType(name: string, span: Span): DeviceInfo {
    const info = this.lookupDevice(name);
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
    const v = this.constCompound(expr, span, env);
    if (v.k !== "scalar") {
      throw new CompileError("expected a compile-time constant number", span);
    }
    return v;
  }

  private constCompound(expr: Expr, span: Span, env: Env): CVal {
    const saved = this.cur;
    const existing = new Set(this.func.blocks.keys());
    const scratch = this.func.newBlock();
    this.cur = scratch;
    const v = this.value(expr, env);
    let failed = v.k === "never" || v.k === "unit";
    const folded = mapOperands(v, (op) => {
      if (op.k === "c") {
        return op;
      }
      const value = evaluateConstant(this.func, scratch.id, op);
      if (value === undefined) {
        failed = true;
        return op;
      }
      return konst(value);
    });
    for (const id of [...this.func.blocks.keys()]) {
      if (!existing.has(id)) {
        this.func.blocks.delete(id);
      }
    }
    this.cur = saved;
    if (failed) {
      throw new CompileError("expected a compile-time constant", span);
    }
    return folded;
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
    const struct = scopeOf(env).structs.get(name);
    if (struct) {
      return { k: "structType", def: struct };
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
    const info = this.lookupDevice(name);
    if (info) {
      return { k: "deviceType", info, typeName: name };
    }
    throw new CompileError(`unknown name '${name}'`, span);
  }

  private constant(name: string, expr: Expr, scope: ModuleScope, span: Span): CVal {
    const cached = this.constCache.get(expr);
    if (cached) {
      return cached;
    }
    if (this.constActive.has(expr)) {
      throw new CompileError(`constant '${name}' refers to itself`, span);
    }
    this.constActive.add(expr);
    try {
      const result = this.constCompound(expr, expr.span, scope.env);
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
      const struct = module.structs.get(name);
      if (struct) {
        return { k: "structType", def: struct };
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
      const hint = v.k === "fn" ? " (did you leave out arguments? A call with too few arguments returns a function)" : "";
      throw new CompileError(`${what} must be a value, found ${describeValue(v)}${hint}`, expr.span);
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
      case "array": {
        const items = expr.items.map((e) => this.value(e, env));
        if (items.some((v) => v.k === "never")) {
          return { k: "never" };
        }
        return { k: "array", items, present: items.map(() => konst(1)) };
      }
      case "hole":
        throw new CompileError("'_' is only allowed as a function argument, e.g. clamp(_, 0, 100)", expr.span);
      case "index": {
        const target = this.value(expr.target, env);
        const index = this.value(expr.index, env);
        if (target.k === "never" || index.k === "never") {
          return { k: "never" };
        }
        return this.indexValue(target, index, expr.span);
      }
    }
  }

  private closureCounter = -1;

  private field(target: CVal, name: string, span: Span): CVal {
    switch (target.k) {
      case "enumType":
        return { k: "scalar", ty: { k: "enum", name: target.name }, op: konst(this.enumVariant(target.name, name, span)) };
      case "module":
        return this.moduleMember(target.scope, name, span);
      case "record": {
        const index = target.def.fields.findIndex((f) => f.name === name);
        const value = target.fields[index];
        if (name === "with") {
          return { k: "method", receiver: target, name };
        }
        const method = target.def.methods.get(name);
        if (method) {
          if (method.decl.params[0]?.name !== "self") {
            throw new CompileError(`${method.decl.name} has no self parameter; call it as ${method.decl.name}(...)`, span);
          }
          return this.bindMethod(target, method);
        }
        if (!value) {
          const members = [...target.def.fields.map((f) => f.name), ...[...target.def.methods.keys()].map((m) => `${m}()`)];
          throw new CompileError(`${target.def.name} has no field or method '${name}' (available: ${members.join(", ")})`, span);
        }
        return value;
      }
      case "structType": {
        const method = target.def.methods.get(name);
        if (!method) {
          throw new CompileError(`${target.def.name} has no function '${name}'${target.def.methods.size ? ` (available: ${[...target.def.methods.keys()].join(", ")})` : ""}`, span);
        }
        return method;
      }
      case "array":
        if (name === "length") {
          return { k: "scalar", ty: NUM, op: this.arrayCount(target) };
        }
        if (ARRAY_METHODS.has(name)) {
          return { k: "method", receiver: target, name };
        }
        throw new CompileError(`arrays have no member '${name}' (available: length, ${[...ARRAY_METHODS].join(", ")})`, span);
      case "deviceType":
        if (name === "hash") {
          return { k: "scalar", ty: NUM, op: konst(target.info.hash) };
        }
        throw new CompileError(`device type ${target.typeName} only has '.hash'`, span);
      case "device":
        return this.deviceField(target, name, span);
      case "slotRef":
        return this.slotField(target.dev, target.slot, name, span);
      case "reagentRef":
        return this.reagentField(target.dev, target.hash, name, span);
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
    const fact = experimental() ? readFact(dev.info.prefab, name) : undefined;
    this.emit({ k: "load", dst, dev: this.deviceRef(dev), prop: konst(prop), ...(fact ? { fact } : {}) });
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

  private reagentField(dev: DeviceVal, hash: Operand, name: string, span: Span): CVal {
    const mode = game.reagentModes[name];
    if (mode === undefined) {
      throw new CompileError(`'${name}' is not a reagent mode (${Object.keys(game.reagentModes).join(", ")})`, span);
    }
    const dst = this.fresh();
    this.emit({ k: "loadReagent", dst, dev: this.deviceRef(dev), mode: konst(mode), hash });
    return { k: "scalar", ty: NUM, op: vref(dst) };
  }

  private reagent(dev: DeviceVal, args: Expr[], env: Env, span: Span): CVal {
    const [arg] = args;
    if (!arg || args.length !== 1) {
      throw new CompileError(`.reagent(...) takes one reagent name like "Iron" or a reagent hash`, span);
    }
    if (dev.binding.k === "batch") {
      throw new CompileError(`reagents can only be read from a single device, not from the group '${dev.label}'`, span);
    }
    if (!dev.info.read.includes("Reagents")) {
      throw new CompileError(`${dev.typeName} (${dev.info.name}) has no reagents`, span);
    }
    const hash = arg.k === "str" ? konst(textHash(arg.value)) : this.numeric(arg, env, "reagent hash");
    return { k: "reagentRef", dev, hash };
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
    if (expr.callee.k === "field" && expr.callee.name === "reagent") {
      const target = this.value(expr.callee.target, env);
      if (target.k === "device") {
        return this.reagent(target, expr.args, env, expr.span);
      }
    }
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
    const partial = this.partialApplication(callee, expr, env);
    if (partial) {
      return partial;
    }
    if (callee.k === "builtin") {
      if (expr.names) {
        throw new CompileError(`built-in ${callee.name} takes no named arguments`, expr.span);
      }
      return this.builtin(callee.name, expr.args, env, expr.span);
    }
    if (callee.k === "method" || callee.k === "structType") {
      const values = expr.args.map((a) => this.value(a, env));
      if (values.some((a) => a.k === "never")) {
        return { k: "never" };
      }
      return callee.k === "method" ? this.method(callee.receiver, callee.name, values, expr.names, expr.span) : this.construct(callee.def, values, expr.names, expr.span);
    }
    if (callee.k !== "fn") {
      throw new CompileError(`${describeValue(callee)} is not callable`, expr.span);
    }
    const values = expr.args.map((a) => this.value(a, env));
    if (values.some((a) => a.k === "never")) {
      return { k: "never" };
    }
    const args = this.orderArgs(callee, values, expr.names, expr.span);
    const calleeScope = scopeOf(callee.env);
    const callerFile = scopeOf(env).file;
    const invoke = (cont: Cont): void => {
      if (calleeScope.file === undefined || calleeScope.file === callerFile) {
        this.invoke(callee, args, cont, expr.span);
        return;
      }
      try {
        this.invoke(callee, args, cont, expr.span);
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

  private partialApplication(callee: CVal, expr: Extract<Expr, { k: "call" }>, env: Env): CVal | undefined {
    const holes = expr.args.filter((a) => a.k === "hole").length;
    let paramNames: string[];
    let required: number;
    if (callee.k === "builtin") {
      const arity = CURRY_ARITY[callee.name] ?? (UNARY_BUILTINS.has(callee.name) ? 1 : BINARY_BUILTINS.has(callee.name) ? 2 : TERNARY_BUILTINS.has(callee.name) ? 3 : undefined);
      if (arity === undefined || expr.names) {
        if (holes > 0) {
          throw new CompileError(`'_' cannot be used with ${callee.name}`, expr.span);
        }
        return undefined;
      }
      paramNames = Array.from({ length: arity }, (_, n) => `#${n}`);
      required = arity;
    } else if (callee.k === "fn") {
      paramNames = paramsOf(callee).map((p) => p.name);
      required = paramsOf(callee).filter((p) => !p.init).length;
    } else {
      if (holes > 0) {
        throw new CompileError(`'_' cannot be used when calling ${describeValue(callee)}`, expr.span);
      }
      return undefined;
    }
    const firstNamed = expr.names?.findIndex((n) => n !== undefined) ?? -1;
    if (firstNamed >= 0 && expr.names?.slice(firstNamed).some((n) => n === undefined)) {
      return undefined;
    }
    const slots: ("hole" | Expr | undefined)[] = paramNames.map(() => undefined);
    let positional = 0;
    for (const [n, arg] of expr.args.entries()) {
      const name = expr.names?.[n];
      const index = name === undefined ? positional++ : paramNames.indexOf(name);
      if (index < 0 || index >= paramNames.length) {
        return undefined;
      }
      slots[index] = arg.k === "hole" ? "hole" : arg;
    }
    const missing = slots.map((slot, n) => slot === "hole" || (slot === undefined && n < required && (callee.k === "builtin" || !paramsOf(callee)[n]?.init)));
    if (!missing.some(Boolean)) {
      return undefined;
    }
    const vars = new Map<string, CVal>([["#f", callee]]);
    const params: Param[] = [];
    const args: Expr[] = [];
    const names: (string | undefined)[] = [];
    slots.forEach((slot, n) => {
      const paramName = paramNames[n] ?? `#${n}`;
      if (missing[n]) {
        params.push({ name: `#h${params.length}`, span: expr.span });
        args.push({ k: "name", name: `#h${params.length - 1}`, span: expr.span });
      } else if (slot !== undefined && slot !== "hole") {
        vars.set(`#a${n}`, this.value(slot, env));
        args.push({ k: "name", name: `#a${n}`, span: expr.span });
      } else {
        return;
      }
      names.push(callee.k === "fn" ? paramName : undefined);
    });
    const label = callee.k === "fn" ? callee.decl.name : callee.k === "builtin" ? callee.name : "function";
    const body: Expr = callee.k === "fn" ? { k: "call", callee: { k: "name", name: "#f", span: expr.span }, args, names, span: expr.span } : { k: "call", callee: { k: "name", name: "#f", span: expr.span }, args, span: expr.span };
    const decl: FnLike = { name: label, params, body, span: expr.span };
    return { k: "fn", decl, env: { vars, parent: env }, id: this.fnId(decl) * 1000003 + ++this.closureCounter };
  }

  private invoke(fn: FnVal, args: (CVal | undefined)[], cont: Cont, span: Span): void {
    if (fn.bound) {
      this.callFunction(fn.bound.method, [fn.bound.self, ...args], cont, span);
      return;
    }
    this.callFunction(fn, args, cont, span);
  }

  private orderArgs(fn: FnVal, values: CVal[], names: (string | undefined)[] | undefined, span: Span): (CVal | undefined)[] {
    const decl = { name: fn.decl.name, params: paramsOf(fn) };
    if (!names) {
      return values;
    }
    const ordered: (CVal | undefined)[] = [];
    values.forEach((value, n) => {
      const name = names[n];
      if (name === undefined) {
        if (names.slice(0, n).some((x) => x !== undefined)) {
          throw new CompileError("positional arguments must come before named ones", span);
        }
        ordered[n] = value;
        return;
      }
      const index = decl.params.findIndex((p) => p.name === name);
      if (index < 0) {
        throw new CompileError(`${decl.name} has no parameter '${name}' (parameters: ${decl.params.map((p) => p.name).join(", ")})`, span);
      }
      if (ordered[index]) {
        throw new CompileError(`argument '${name}' is given twice`, span);
      }
      ordered[index] = value;
    });
    return Array.from({ length: Math.max(ordered.length, 0) }, (_, n) => ordered[n]);
  }

  private construct(def: StructDef, values: CVal[], names: (string | undefined)[] | undefined, span: Span, base?: CVal[]): CVal {
    const fields: (CVal | undefined)[] = base ? [...base] : def.fields.map(() => undefined);
    const assigned = new Set<number>();
    values.forEach((value, n) => {
      const name = names?.[n];
      const index = name === undefined ? n : def.fields.findIndex((f) => f.name === name);
      if (name !== undefined && index < 0) {
        throw new CompileError(`${def.name} has no field '${name}' (fields: ${def.fields.map((f) => f.name).join(", ")})`, span);
      }
      if (index >= def.fields.length) {
        throw new CompileError(`${def.name} has ${def.fields.length} fields, got ${values.length} values`, span);
      }
      if (assigned.has(index)) {
        throw new CompileError(`field '${def.fields[index]?.name}' is given twice`, span);
      }
      assigned.add(index);
      const type = def.fields[index]?.type;
      if (type) {
        this.checkType(type, value, `field '${def.fields[index]?.name}' of ${def.name}`, def.scope);
      }
      fields[index] = value;
    });
    const missing = def.fields.filter((_, n) => !fields[n]).map((f) => f.name);
    if (missing.length > 0) {
      throw new CompileError(`${def.name} is missing ${missing.map((m) => `'${m}'`).join(", ")}`, span);
    }
    return { k: "record", def, fields: fields.map((f) => f ?? { k: "unit" }) };
  }

  private apply(f: CVal, args: CVal[], span: Span): CVal {
    if (f.k === "builtin") {
      const scope: Env = { vars: new Map(args.map((a, n): [string, CVal] => [`#${n}`, a])), parent: this.globals };
      return this.builtin(
        f.name,
        args.map((_, n): Expr => ({ k: "name", name: `#${n}`, span })),
        scope,
        span,
      );
    }
    if (f.k === "structType") {
      return this.construct(f.def, args, undefined, span);
    }
    if (f.k === "method") {
      return this.method(f.receiver, f.name, args, undefined, span);
    }
    if (f.k !== "fn") {
      throw new CompileError(`${describeValue(f)} is not a function`, span);
    }
    const cont = this.newCont();
    this.invoke(f, args, cont, span);
    return this.resume(cont);
  }

  private takesIndex(f: CVal): boolean {
    return f.k === "fn" && paramsOf(f).length >= 2;
  }

  private truth(value: CVal, what: string, span: Span): Operand {
    if (value.k === "never") {
      return konst(0);
    }
    if (value.k !== "scalar" || value.ty.k !== "bool") {
      throw new CompileError(`${what} must return bool, found ${describeValue(value)}`, span);
    }
    return value.op;
  }

  private when(cond: Operand, then: () => CVal, otherwise: (() => CVal) | undefined, span: Span): CVal {
    if (cond.k === "c") {
      return cond.v !== 0 ? then() : otherwise ? otherwise() : { k: "unit" };
    }
    const cont = this.newCont();
    const thenBlock = this.func.newBlock();
    const elseBlock = this.func.newBlock();
    this.terminate({ k: "branch", cond, then: { block: thenBlock.id, args: [] }, else: { block: elseBlock.id, args: [] } });
    this.cur = thenBlock;
    this.deliver(cont, then(), span);
    this.cur = elseBlock;
    this.deliver(cont, otherwise ? otherwise() : cont.shape ? zeroOf(cont.shape) : { k: "unit" }, span);
    return this.resume(cont);
  }

  private selectValue(cond: Operand, a: CVal, b: CVal, span: Span): CVal {
    if (cond.k === "c") {
      return cond.v !== 0 ? a : b;
    }
    if (a.k === "scalar" && b.k === "scalar") {
      if (scalarName(a.ty) !== scalarName(b.ty) && (a.ty.k === "enum" || b.ty.k === "enum")) {
        throw new CompileError(`cannot choose between ${scalarName(a.ty)} and ${scalarName(b.ty)}`, span);
      }
      return { k: "scalar", ty: a.ty.k === b.ty.k ? a.ty : NUM, op: this.op("select", [cond, a.op, b.op]) };
    }
    if (a.k === "tuple" && b.k === "tuple" && a.items.length === b.items.length) {
      return { k: "tuple", items: a.items.map((item, n) => this.selectValue(cond, item, b.items[n] ?? item, span)) };
    }
    if (a.k === "record" && b.k === "record" && a.def === b.def) {
      return { k: "record", def: a.def, fields: a.fields.map((f, n) => this.selectValue(cond, f, b.fields[n] ?? f, span)) };
    }
    if (a.k === "array" && b.k === "array" && a.items.length === b.items.length) {
      return {
        k: "array",
        items: a.items.map((item, n) => this.selectValue(cond, item, b.items[n] ?? item, span)),
        present: a.present.map((p, n) => this.op("select", [cond, p, b.present[n] ?? p])),
      };
    }
    const ka = staticKey(a);
    if (ka !== undefined && ka === staticKey(b)) {
      return a;
    }
    return this.when(cond, () => a, () => b, span);
  }

  private arrayCount(array: Extract<CVal, { k: "array" }>): Operand {
    return array.present.reduce<Operand>((acc, p) => this.op("add", [acc, p]), konst(0));
  }

  private requireUnmasked(array: Extract<CVal, { k: "array" }>, what: string, span: Span): void {
    if (isMasked(array.present)) {
      throw new CompileError(`${what} is not available on a filtered array; use fold, find or the reductions instead`, span);
    }
  }

  private constInt(value: CVal | undefined, what: string, span: Span): number {
    if (!value || value.k !== "scalar" || value.op.k !== "c" || !Number.isInteger(value.op.v)) {
      throw new CompileError(`${what} must be a whole number known at compile time`, span);
    }
    return value.op.v;
  }

  private indexValue(target: CVal, index: CVal, span: Span): CVal {
    if (target.k === "tuple" && index.k === "scalar" && index.op.k === "c") {
      const item = target.items[index.op.v];
      if (!item) {
        throw new CompileError(`index ${index.op.v} is outside the tuple of ${target.items.length}`, span);
      }
      return item;
    }
    if (target.k !== "array") {
      throw new CompileError(`cannot index ${describeValue(target)}`, span);
    }
    if (index.k !== "scalar" || index.ty.k === "enum") {
      throw new CompileError(`array index must be a number, found ${describeValue(index)}`, span);
    }
    this.requireUnmasked(target, "indexing", span);
    const last = target.items[target.items.length - 1];
    if (!last) {
      throw new CompileError("cannot index an empty array", span);
    }
    if (index.op.k === "c") {
      const item = target.items[index.op.v];
      if (!item) {
        throw new CompileError(`index ${index.op.v} is outside the array of ${target.items.length}`, span);
      }
      return item;
    }
    let acc = last;
    for (let n = target.items.length - 2; n >= 0; --n) {
      const item = target.items[n];
      if (item) {
        acc = this.selectValue(this.op("seq", [index.op, konst(n)]), item, acc, span);
      }
    }
    return acc;
  }

  private method(receiver: CVal, name: string, args: CVal[], names: (string | undefined)[] | undefined, span: Span): CVal {
    if (receiver.k === "record") {
      if (name !== "with" || !names || names.some((n) => n === undefined)) {
        throw new CompileError(`${receiver.def.name}.with(...) takes named fields, e.g. p.with(x: 3)`, span);
      }
      return this.construct(receiver.def, args, names, span, receiver.fields);
    }
    if (receiver.k !== "array") {
      throw new CompileError(`${describeValue(receiver)} has no method ${name}`, span);
    }
    if (names) {
      throw new CompileError(`array method ${name} takes no named arguments`, span);
    }
    const arity = (min: number, max = min): void => {
      if (args.length < min || args.length > max) {
        throw new CompileError(`${name} expects ${min === max ? min : `${min} to ${max}`} argument${max === 1 ? "" : "s"}, got ${args.length}`, span);
      }
    };
    const { items, present } = receiver;
    const masked = isMasked(present);
    const fn = (): CVal => {
      const [f] = args;
      if (!f) {
        throw new CompileError(`${name} needs a function`, span);
      }
      return f;
    };
    const call = (f: CVal, item: CVal, n: number): CVal => this.apply(f, this.takesIndex(f) ? [item, { k: "scalar", ty: NUM, op: konst(n) }] : [item], span);
    const numbers = (): Operand[] =>
      items.map((item) => {
        if (item.k !== "scalar" || item.ty.k === "enum") {
          throw new CompileError(`${name} needs an array of numbers, found ${describeValue(item)}`, span);
        }
        return item.op;
      });
    const test = (f: CVal | undefined, item: CVal, n: number, what: string): Operand => {
      const p = present[n] ?? konst(1);
      if (!f) {
        return p;
      }
      const result = p.k === "c" && p.v === 1 ? this.truth(call(f, item, n), what, span) : this.truth(this.when(p, () => call(f, item, n), () => ({ k: "scalar", ty: BOOL, op: konst(0) }), span), what, span);
      return this.op("and", [p, result]);
    };
    const equal = (item: CVal, value: CVal): Operand => {
      if (item.k === "scalar" && value.k === "scalar") {
        return this.op("seq", [item.op, value.op]);
      }
      const a = staticKey(item);
      return konst(a !== undefined && a === staticKey(value) ? 1 : 0);
    };
    const array = (next: CVal[], nextPresent: Operand[]): CVal => ({ k: "array", items: next, present: nextPresent });
    switch (name) {
      case "map": {
        arity(1);
        const f = fn();
        return array(
          items.map((item, n) => {
            const p = present[n] ?? konst(1);
            return p.k === "c" && p.v === 1 ? call(f, item, n) : this.when(p, () => call(f, item, n), undefined, span);
          }),
          present,
        );
      }
      case "forEach": {
        arity(1);
        const f = fn();
        items.forEach((item, n) => {
          const p = present[n] ?? konst(1);
          if (p.k === "c" && p.v === 1) {
            call(f, item, n);
          } else {
            this.when(p, () => (call(f, item, n), { k: "unit" }), () => ({ k: "unit" }), span);
          }
        });
        return { k: "unit" };
      }
      case "filter": {
        arity(1);
        const f = fn();
        return array(
          items,
          items.map((item, n) => test(f, item, n, "filter predicate")),
        );
      }
      case "fold": {
        arity(2);
        const [init, f] = args;
        if (!init || !f) {
          throw new CompileError("fold expects (initial, fn(acc, x) => ...)", span);
        }
        return items.reduce<CVal>((acc, item, n) => {
          const p = present[n] ?? konst(1);
          const step = (): CVal => this.apply(f, f.k === "fn" && paramsOf(f).length >= 3 ? [acc, item, { k: "scalar", ty: NUM, op: konst(n) }] : [acc, item], span);
          return p.k === "c" && p.v === 1 ? step() : this.when(p, step, () => acc, span);
        }, init);
      }
      case "reduce": {
        arity(1);
        this.requireUnmasked(receiver, "reduce", span);
        const f = fn();
        const [first, ...rest] = items;
        if (!first) {
          throw new CompileError("reduce needs a non-empty array; use fold with an initial value", span);
        }
        return rest.reduce<CVal>((acc, item) => this.apply(f, [acc, item], span), first);
      }
      case "sum":
      case "product": {
        arity(0);
        const neutral = name === "sum" ? 0 : 1;
        const op = name === "sum" ? "add" : "mul";
        const values = numbers().map((v, n) => (masked ? this.op("select", [present[n] ?? konst(1), v, konst(neutral)]) : v));
        return { k: "scalar", ty: NUM, op: values.reduce<Operand>((acc, v) => this.op(op, [acc, v]), konst(neutral)) };
      }
      case "min":
      case "max": {
        arity(0);
        const empty = konst(name === "min" ? Infinity : -Infinity);
        const values = numbers().map((v, n) => (masked ? this.op("select", [present[n] ?? konst(1), v, empty]) : v));
        const [first, ...rest] = values;
        return { k: "scalar", ty: NUM, op: first ? rest.reduce<Operand>((acc, v) => this.op(name, [acc, v]), first) : empty };
      }
      case "average": {
        arity(0);
        const sum = this.method(receiver, "sum", [], undefined, span);
        return { k: "scalar", ty: NUM, op: this.op("div", [sum.k === "scalar" ? sum.op : konst(0), this.arrayCount(receiver)]) };
      }
      case "count": {
        arity(0, 1);
        const [f] = args;
        return { k: "scalar", ty: NUM, op: items.reduce<Operand>((acc, item, n) => this.op("add", [acc, test(f, item, n, "count predicate")]), konst(0)) };
      }
      case "any":
      case "all":
      case "none": {
        arity(0, 1);
        const [f] = args;
        if (name === "all") {
          return {
            k: "scalar",
            ty: BOOL,
            op: items.reduce<Operand>((acc, item, n) => {
              const p = present[n] ?? konst(1);
              const ok = !f ? konst(1) : p.k === "c" && p.v === 1 ? this.truth(call(f, item, n), "all predicate", span) : this.op("or", [this.op("seqz", [p]), test(f, item, n, "all predicate")]);
              return this.op("and", [acc, ok]);
            }, konst(1)),
          };
        }
        const any = items.reduce<Operand>((acc, item, n) => this.op("or", [acc, test(f, item, n, `${name} predicate`)]), konst(0));
        return { k: "scalar", ty: BOOL, op: name === "any" ? any : this.op("seqz", [any]) };
      }
      case "contains": {
        arity(1);
        const [value] = args;
        return { k: "scalar", ty: BOOL, op: items.reduce<Operand>((acc, item, n) => this.op("or", [acc, this.op("and", [present[n] ?? konst(1), value ? equal(item, value) : konst(0)])]), konst(0)) };
      }
      case "indexOf": {
        arity(1);
        this.requireUnmasked(receiver, "indexOf", span);
        const [value] = args;
        let acc: Operand = konst(-1);
        for (let n = items.length - 1; n >= 0; --n) {
          const item = items[n];
          if (item && value) {
            acc = this.op("select", [equal(item, value), konst(n), acc]);
          }
        }
        return { k: "scalar", ty: NUM, op: acc };
      }
      case "find": {
        arity(2);
        const [f, fallback] = args;
        if (!f || !fallback) {
          throw new CompileError("find expects (fn(x) => bool, default)", span);
        }
        let acc = fallback;
        for (let n = items.length - 1; n >= 0; --n) {
          const item = items[n];
          if (item) {
            acc = this.selectValue(test(f, item, n, "find predicate"), item, acc, span);
          }
        }
        return acc;
      }
      case "first":
      case "last": {
        arity(0, 1);
        const [fallback] = args;
        const order = items.map((_, n) => n);
        if (name === "first") {
          order.reverse();
        }
        if (!masked) {
          const item = name === "first" ? items[0] : items[items.length - 1];
          if (item) {
            return item;
          }
        }
        if (!fallback) {
          throw new CompileError(`${name}() of ${masked ? "a filtered" : "an empty"} array needs a default, e.g. ${name}(0)`, span);
        }
        return order.reduce<CVal>((acc, n) => {
          const item = items[n];
          return item ? this.selectValue(present[n] ?? konst(1), item, acc, span) : acc;
        }, fallback);
      }
      case "reverse":
        arity(0);
        return array([...items].reverse(), [...present].reverse());
      case "take":
      case "drop": {
        arity(1);
        const count = Math.max(0, this.constInt(args[0], `${name} count`, span));
        this.requireUnmasked(receiver, name, span);
        return name === "take" ? array(items.slice(0, count), present.slice(0, count)) : array(items.slice(count), present.slice(count));
      }
      case "append":
      case "prepend": {
        arity(1);
        const [value] = args;
        if (!value) {
          throw new CompileError(`${name} needs a value`, span);
        }
        return name === "append" ? array([...items, value], [...present, konst(1)]) : array([value, ...items], [konst(1), ...present]);
      }
      case "concat": {
        arity(1);
        const [other] = args;
        if (other?.k !== "array") {
          throw new CompileError(`concat needs an array, found ${other ? describeValue(other) : "nothing"}`, span);
        }
        return array([...items, ...other.items], [...present, ...other.present]);
      }
      case "set": {
        arity(2);
        this.requireUnmasked(receiver, "set", span);
        const [index, value] = args;
        if (!index || index.k !== "scalar" || !value) {
          throw new CompileError("set expects (index, value)", span);
        }
        return array(
          items.map((item, n) => this.selectValue(this.op("seq", [index.op, konst(n)]), value, item, span)),
          present,
        );
      }
      case "zip": {
        arity(1);
        const [other] = args;
        if (other?.k !== "array") {
          throw new CompileError(`zip needs an array, found ${other ? describeValue(other) : "nothing"}`, span);
        }
        const length = Math.min(items.length, other.items.length);
        return array(
          items.slice(0, length).map((item, n): CVal => ({ k: "tuple", items: [item, other.items[n] ?? item] })),
          present.slice(0, length).map((p, n) => this.op("and", [p, other.present[n] ?? konst(1)])),
        );
      }
      case "withIndex":
        arity(0);
        return array(
          items.map((item, n): CVal => ({ k: "tuple", items: [{ k: "scalar", ty: NUM, op: konst(n) }, item] })),
          present,
        );
      case "sort": {
        arity(0);
        this.requireUnmasked(receiver, "sort", span);
        const values = numbers();
        for (let pass = 0; pass < values.length; ++pass) {
          for (let n = pass % 2; n + 1 < values.length; n += 2) {
            const a = values[n] ?? konst(0);
            const b = values[n + 1] ?? konst(0);
            values[n] = this.op("min", [a, b]);
            values[n + 1] = this.op("max", [a, b]);
          }
        }
        return array(
          values.map((op): CVal => ({ k: "scalar", ty: NUM, op })),
          present,
        );
      }
      default:
        throw new CompileError(`arrays have no method ${name}`, span);
    }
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

  private callFunction(fn: Extract<CVal, { k: "fn" }>, args: (CVal | undefined)[], cont: Cont, span: Span): void {
    const decl = fn.decl;
    if (args.length > decl.params.length) {
      throw new CompileError(`${decl.name} expects ${decl.params.length} arguments, got ${args.length}`, span);
    }
    const fullArgs = decl.params.map((param, n): CVal => {
      const given = args[n];
      if (given) {
        return given;
      }
      if (!param.init) {
        throw new CompileError(`${decl.name} is missing argument '${param.name}'`, span);
      }
      return this.value(param.init, fn.env);
    });
    decl.params.forEach((param, n) => {
      const arg = fullArgs[n];
      if (param.type && arg) {
        this.checkType(param.type, arg, `argument '${param.name}' of ${decl.name}`, scopeOf(fn.env));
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
      this.visitBinding?.(param.span, rebuilt);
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
    const params = paramsOf(value);
    const required = params.filter((p) => !p.init).length;
    if (arity < required || arity > params.length) {
      throw new CompileError(`${what} must take ${arity} argument${arity === 1 ? "" : "s"}, but ${value.decl.name} takes ${required === params.length ? required : `${required} to ${params.length}`}`, type.span);
    }
  }

  private checkType(type: TypeExpr, value: CVal, what: string, scope?: ModuleScope): void {
    if (value.k === "never") {
      return;
    }
    if (type.k === "array") {
      if (value.k !== "array") {
        throw new CompileError(`${what} must be an array, found ${describeValue(value)}`, type.span);
      }
      value.items.forEach((item) => this.checkType(type.item, item, `${what} (element)`, scope));
      return;
    }
    if (type.k === "tuple") {
      if (value.k !== "tuple" || value.items.length !== type.items.length) {
        throw new CompileError(`${what} must be a ${type.items.length}-tuple, found ${describeValue(value)}`, type.span);
      }
      type.items.forEach((t, n) => {
        const item = value.items[n];
        if (item) {
          this.checkType(t, item, what, scope);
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
    const struct = scope?.structs.get(name) ?? this.mainScope.structs.get(name);
    if (struct) {
      if (value.k !== "record" || value.def !== struct) {
        throw new CompileError(`${what} must be ${name}, found ${describeValue(value)}`, type.span);
      }
      return;
    }
    const info = this.lookupDevice(name);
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
    if (!cont.shape || !cont.join) {
      const args = flatten(value);
      const params = args.map(() => this.fresh());
      cont.join = this.func.newBlock(params);
      cont.shape = renumber(shape);
      this.terminate({ k: "jump", edge: { block: cont.join.id, args } });
      return;
    }
    cont.shape = unify(cont.shape, shape, span);
    this.terminate({ k: "jump", edge: { block: cont.join.id, args: flattenAs(value, cont.shape) } });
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
        this.visitBinding?.(pattern.span, value);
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
      case "struct": {
        const fields = this.structPatternFields(pattern, value, scope);
        fields.forEach(([p, field]) => this.bindPattern(p, field, scope));
        return;
      }
      default:
        throw new CompileError("only names, '_', tuples and structs can be bound with let", pattern.span);
    }
  }

  private structPatternFields(pattern: Extract<Pattern, { k: "struct" }>, value: CVal, env: Env): [Pattern, CVal][] {
    const def = scopeOf(env).structs.get(pattern.name);
    if (!def) {
      throw new CompileError(`unknown struct '${pattern.name}'`, pattern.span);
    }
    if (value.k !== "record" || value.def !== def) {
      throw new CompileError(`pattern ${pattern.name}(...) does not match ${describeValue(value)}`, pattern.span);
    }
    return pattern.items.map((p, n): [Pattern, CVal] => {
      const name = pattern.names[n];
      const index = name === undefined ? n : def.fields.findIndex((f) => f.name === name);
      const field = value.fields[index];
      if (!field) {
        throw new CompileError(name === undefined ? `${def.name} has only ${def.fields.length} fields` : `${def.name} has no field '${name}'`, p.span);
      }
      return [p, field];
    });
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
    if (owner.k === "reagentRef") {
      throw new CompileError("reagents are read-only", target.span);
    }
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
    const limits = experimental() ? writeLimits(owner.info.prefab, target.name) : undefined;
    if (owner.binding.k === "batch") {
      this.emit({ k: "storeBatch", batch: this.batchRef(owner), prop: konst(prop), value, ...(limits ? { limits } : {}) });
    } else {
      this.emit({ k: "store", dev: this.deviceRef(owner), prop: konst(prop), value, ...(limits ? { limits } : {}) });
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
      case "-": {
        const operand = this.value(expr.operand, env);
        if (operand.k === "record") {
          const negate = operand.def.methods.get("neg");
          if (!negate) {
            throw new CompileError(`${operand.def.name} does not support unary -: define a method neg(self) in impl ${operand.def.name}`, expr.span);
          }
          return this.apply(this.bindMethod(operand, negate), [], expr.span);
        }
        if (operand.k === "never") {
          return operand;
        }
        return { k: "scalar", ty: NUM, op: this.op("sub", [konst(0), this.numericValue(operand, "operand of -", expr.span)]) };
      }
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
    const bitwise = BITWISE[op];
    const compare = COMPARE[op];
    if (!arith && !bitwise && !compare) {
      throw new CompileError(`unknown operator ${op}`, expr.span);
    }
    const left = this.value(expr.left, env);
    const right = this.value(expr.right, env);
    if (left.k === "never" || right.k === "never") {
      return { k: "never" };
    }
    if (left.k === "record" || right.k === "record" || ((op === "==" || op === "!=") && (left.k === "tuple" || left.k === "array"))) {
      return this.overloaded(op, left, right, expr.span);
    }
    if (arith || bitwise) {
      const a = this.numericValue(left, `left side of ${op}`, expr.left.span);
      const b = this.numericValue(right, `right side of ${op}`, expr.right.span);
      return { k: "scalar", ty: NUM, op: this.op(arith ?? bitwise ?? "add", [a, b]) };
    }
    const a = this.scalarValue(left, `left side of ${op}`, expr.left.span);
    const b = this.scalarValue(right, `right side of ${op}`, expr.right.span);
    if (op !== "==" && op !== "!=") {
      if (a.ty.k === "enum" || b.ty.k === "enum") {
        throw new CompileError(`enums can only be compared with == and !=`, expr.span);
      }
    } else if ((a.ty.k === "enum" || b.ty.k === "enum") && scalarName(a.ty) !== scalarName(b.ty)) {
      throw new CompileError(`cannot compare ${scalarName(a.ty)} with ${scalarName(b.ty)}`, expr.span);
    }
    return { k: "scalar", ty: BOOL, op: this.op(compare ?? "seq", [a.op, b.op]) };
  }

  private scalarValue(v: CVal, what: string, span: Span): Extract<CVal, { k: "scalar" }> {
    if (v.k !== "scalar") {
      const hint = v.k === "fn" ? " (did you leave out arguments? A call with too few arguments returns a function)" : "";
      throw new CompileError(`${what} must be a value, found ${describeValue(v)}${hint}`, span);
    }
    return v;
  }

  private numericValue(v: CVal, what: string, span: Span): Operand {
    const scalar = this.scalarValue(v, what, span);
    if (scalar.ty.k === "enum") {
      throw new CompileError(`${what} is enum ${scalar.ty.name}, convert it with num(...) first`, span);
    }
    return scalar.op;
  }

  private bindMethod(record: Extract<CVal, { k: "record" }>, method: FnVal): FnVal {
    return { k: "fn", decl: method.decl, env: method.env, id: method.id * 1000003 + ++this.closureCounter, bound: { self: record, method } };
  }

  private overloaded(op: string, left: CVal, right: CVal, span: Span): CVal {
    if (op === "==" || op === "!=") {
      const custom = left.k === "record" ? left.def.methods.get("eq") : undefined;
      const equal = custom && left.k === "record" ? this.truth(this.apply(this.bindMethod(left, custom), [right], span), `${left.def.name}.eq`, span) : this.structuralEqual(left, right, span);
      return { k: "scalar", ty: BOOL, op: op === "==" ? equal : this.op("seqz", [equal]) };
    }
    const name = OPERATOR_METHODS[op];
    if (!name) {
      const subject = left.k === "record" ? left : right;
      throw new CompileError(`${describeValue(subject)} does not support ${op}`, span);
    }
    if (left.k === "record") {
      const method = left.def.methods.get(name);
      if (method) {
        return this.apply(this.bindMethod(left, method), [right], span);
      }
    }
    if (right.k === "record") {
      const method = right.def.methods.get(`r${name}`);
      if (method) {
        return this.apply(this.bindMethod(right, method), [left], span);
      }
    }
    const subject = left.k === "record" ? left : right;
    throw new CompileError(`${describeValue(subject)} does not support ${op}: define ${left.k === "record" ? `a method ${name}(self, other)` : `a method r${name}(self, other)`} in impl ${describeValue(subject)}`, span);
  }

  private structuralEqual(a: CVal, b: CVal, span: Span): Operand {
    if (a.k === "scalar" && b.k === "scalar") {
      if ((a.ty.k === "enum" || b.ty.k === "enum") && scalarName(a.ty) !== scalarName(b.ty)) {
        throw new CompileError(`cannot compare ${scalarName(a.ty)} with ${scalarName(b.ty)}`, span);
      }
      return this.op("seq", [a.op, b.op]);
    }
    const all = (pairs: [CVal, CVal][]): Operand => pairs.reduce<Operand>((acc, [x, y]) => this.op("and", [acc, this.structuralEqual(x, y, span)]), konst(1));
    if (a.k === "record" && b.k === "record" && a.def === b.def) {
      return all(a.fields.map((f, n): [CVal, CVal] => [f, b.fields[n] ?? f]));
    }
    if (a.k === "tuple" && b.k === "tuple" && a.items.length === b.items.length) {
      return all(a.items.map((item, n): [CVal, CVal] => [item, b.items[n] ?? item]));
    }
    if (a.k === "array" && b.k === "array" && a.items.length === b.items.length) {
      if (isMasked(a.present) || isMasked(b.present)) {
        throw new CompileError("filtered arrays cannot be compared with ==", span);
      }
      return all(a.items.map((item, n): [CVal, CVal] => [item, b.items[n] ?? item]));
    }
    const ka = staticKey(a);
    if (ka !== undefined && staticKey(b) !== undefined) {
      return konst(ka === staticKey(b) ? 1 : 0);
    }
    throw new CompileError(`cannot compare ${describeValue(a)} with ${describeValue(b)}`, span);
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
    const irrefutable = (p: Pattern): boolean => p.k === "wild" || (p.k === "name" && !this.isVariantName(p.name, subject) && !this.constantPattern(p.name, env)) || (p.k === "or" && p.alts.some(irrefutable)) || (p.k === "tuple" && p.items.every(irrefutable)) || (p.k === "struct" && p.items.every(irrefutable));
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
            if (subject.k !== "scalar" || value.k !== "scalar" || subject.ty.k !== value.ty.k) {
              throw new CompileError(`constant pattern ${pattern.name} does not match ${describeValue(subject)}`, pattern.span);
            }
            return this.op("seq", [subject.op, value.op]);
          }
        }
        scope.vars.set(pattern.name, subject);
        this.visitBinding?.(pattern.span, subject);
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
      case "struct": {
        const tests = this.structPatternFields(pattern, subject, scope).map(([p, field]) => this.patternTest(p, field, scope, arm));
        return tests.reduce<Operand>((acc, t) => this.op("and", [acc, t]), konst(1));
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
      case "range": {
        const bounds = argExprs.map((a) => this.value(a, env));
        if (bounds.length < 1 || bounds.length > 3) {
          throw new CompileError("range expects (end), (start, end) or (start, end, step)", span);
        }
        const [a, b, c] = bounds.map((v) => this.constInt(v, "range bound", span));
        const [start, end, step] = b === undefined ? [0, a ?? 0, 1] : [a ?? 0, b, c ?? 1];
        if (step === 0) {
          throw new CompileError("range step must not be 0", span);
        }
        const values: number[] = [];
        for (let v = start; step > 0 ? v < end : v > end; v += step) {
          values.push(v);
        }
        if (values.length > 256) {
          throw new CompileError(`range of ${values.length} elements is too long to unroll (at most 256)`, span);
        }
        return { k: "array", items: values.map((v): CVal => ({ k: "scalar", ty: NUM, op: konst(v) })), present: values.map(() => konst(1)) };
      }
      case "repeat": {
        arity(2);
        const [valueExpr, countExpr] = argExprs;
        const value = valueExpr ? this.value(valueExpr, env) : { k: "unit" as const };
        const count = this.constInt(countExpr ? this.value(countExpr, env) : undefined, "repeat count", span);
        return { k: "array", items: Array.from({ length: count }, () => value), present: Array.from({ length: count }, () => konst(1)) };
      }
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
        return { k: "scalar", ty: NUM, op: konst(lookupPrefabHash(text) ?? textHash(text)) };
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

const mapOperands = (value: CVal, f: (op: Operand) => Operand): CVal => {
  switch (value.k) {
    case "scalar":
      return { ...value, op: f(value.op) };
    case "tuple":
      return { k: "tuple", items: value.items.map((item) => mapOperands(item, f)) };
    case "record":
      return { k: "record", def: value.def, fields: value.fields.map((field) => mapOperands(field, f)) };
    case "array":
      return { k: "array", items: value.items.map((item) => mapOperands(item, f)), present: value.present.map(f) };
    default:
      return value;
  }
};

const paramsOf = (fn: FnVal): Param[] => (fn.bound ? fn.decl.params.slice(1) : fn.decl.params);

const BOOL_SHAPE: Shape = { k: "scalar", ty: BOOL, index: 0 };

const isMasked = (present: Operand[]): boolean => present.some((p) => !(p.k === "c" && p.v === 1));

const shapeOf = (value: CVal): Shape => {
  switch (value.k) {
    case "scalar":
      return { k: "scalar", ty: value.ty, index: 0 };
    case "tuple":
      return { k: "tuple", items: value.items.map(shapeOf) };
    case "array": {
      const masked = isMasked(value.present);
      return { k: "array", items: value.items.map(shapeOf), masked, present: masked ? value.present.map(() => BOOL_SHAPE) : [] };
    }
    case "record":
      return { k: "record", def: value.def, fields: value.fields.map(shapeOf) };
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
    case "array":
      return `[${shape.items.map(shapeKey).join(",")}${shape.masked ? "?" : ""}]`;
    case "record":
      return `${shape.def.name}{${shape.fields.map(shapeKey).join(",")}}`;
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
    case "array":
      return [...value.items.flatMap(flatten), ...(isMasked(value.present) ? value.present : [])];
    case "record":
      return value.fields.flatMap(flatten);
    default:
      return [];
  }
};

const flattenAs = (value: CVal, shape: Shape): Operand[] => {
  if (shape.k === "tuple" && value.k === "tuple") {
    return value.items.flatMap((item, n) => flattenAs(item, shape.items[n] ?? shapeOf(item)));
  }
  if (shape.k === "array" && value.k === "array") {
    return [...value.items.flatMap((item, n) => flattenAs(item, shape.items[n] ?? shapeOf(item))), ...(shape.masked ? value.present : [])];
  }
  if (shape.k === "record" && value.k === "record") {
    return value.fields.flatMap((field, n) => flattenAs(field, shape.fields[n] ?? shapeOf(field)));
  }
  return flatten(value);
};

const countScalars = (shape: Shape): number => {
  switch (shape.k) {
    case "scalar":
      return 1;
    case "tuple":
      return shape.items.reduce((acc, s) => acc + countScalars(s), 0);
    case "array":
      return shape.items.reduce((acc, s) => acc + countScalars(s), 0) + shape.present.length;
    case "record":
      return shape.fields.reduce((acc, s) => acc + countScalars(s), 0);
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
      case "array": {
        const items = s.items.map(walk);
        return { k: "array", items, masked: s.masked, present: s.present.map(walk) };
      }
      case "record":
        return { k: "record", def: s.def, fields: s.fields.map(walk) };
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
      case "array": {
        const items = s.items.map(walk);
        const present = s.masked ? s.present.map((p) => (p.k === "scalar" ? vref(params[p.index] ?? -1) : konst(1))) : s.items.map(() => konst(1));
        return { k: "array", items, present };
      }
      case "record":
        return { k: "record", def: s.def, fields: s.fields.map(walk) };
      case "static":
        return s.value;
      case "unit":
        return { k: "unit" };
    }
  };
  return walk(numbered);
};

const zeroOf = (shape: Shape): CVal => {
  switch (shape.k) {
    case "scalar":
      return { k: "scalar", ty: shape.ty, op: konst(0) };
    case "tuple":
      return { k: "tuple", items: shape.items.map(zeroOf) };
    case "array":
      return { k: "array", items: shape.items.map(zeroOf), present: shape.items.map(() => konst(shape.masked ? 0 : 1)) };
    case "record":
      return { k: "record", def: shape.def, fields: shape.fields.map(zeroOf) };
    case "static":
      return shape.value;
    case "unit":
      return { k: "unit" };
  }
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
  if (a.k === "array" && b.k === "array") {
    if (a.items.length !== b.items.length) {
      throw new CompileError(`branches produce arrays of ${a.items.length} and ${b.items.length} elements`, span);
    }
    if (!a.masked && b.masked) {
      throw new CompileError("branches produce a filtered and an unfiltered array; filter both or neither", span);
    }
    return { k: "array", items: a.items.map((item, n) => unify(item, b.items[n] ?? item, span)), masked: a.masked, present: a.present };
  }
  if (a.k === "record" && b.k === "record" && a.def === b.def) {
    return { k: "record", def: a.def, fields: a.fields.map((field, n) => unify(field, b.fields[n] ?? field, span)) };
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
