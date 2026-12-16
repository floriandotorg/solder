import { game } from "../game";
import { CompileError, type Expr, type Param, type Pattern, type Program, type Span, type TypeExpr } from "../lang/ast";
import { docLookup, parseDeclarations } from "../lang/parser";
import { inspectBindings } from "../lower/lower";
import { describeValue, type CVal } from "../lower/values";
import { guideId } from "./docindex";

type SymbolInfo = { title: string; signature: string; markdown: string; docId?: string };
type Scope = Map<string, SymbolInfo>;

const annotation = (type: TypeExpr): string => {
  switch (type.k) {
    case "named": return type.name;
    case "array": return `[${annotation(type.item)}]`;
    case "tuple": return `(${type.items.map(annotation).join(", ")})`;
    case "fn": return `fn(${type.params.map(annotation).join(", ")})${type.ret ? ` -> ${annotation(type.ret)}` : ""}`;
  }
};

const valueType = (value: CVal): string => {
  switch (value.k) {
    case "array": return `[${[...new Set(value.items.map(valueType))].join(" | ")}]`;
    case "tuple": return `(${value.items.map(valueType).join(", ")})`;
    case "device": return value.typeName;
    default: return describeValue(value);
  }
};

const constantText = (value: CVal, enums: Map<string, Map<number, string>>): string => {
  const format = (item: CVal) => constantText(item, enums);
  switch (value.k) {
    case "scalar": {
      if (value.op.k !== "c") {
        return "?";
      }
      const number = value.op.v;
      if (value.ty.k === "bool") {
        return String(number !== 0);
      }
      if (value.ty.k === "enum") {
        const name = value.ty.name;
        const variant = enums.get(name)?.get(number) ?? Object.entries(game.enums[name] ?? {}).find(([, v]) => v === number)?.[0];
        if (variant) {
          return `${name}.${variant}`;
        }
      }
      return String(number);
    }
    case "array": return `[${value.items.filter((_, n) => {
      const present = value.present[n];
      return present?.k !== "c" || present.v !== 0;
    }).map(format).join(", ")}]`;
    case "tuple": return `(${value.items.map(format).join(", ")})`;
    case "record": return `${value.def.name}(${value.fields.map(format).join(", ")})`;
    default: return describeValue(value);
  }
};

const inferredValues = (program: Program): Map<Span, CVal[]> => {
  const values = new Map<Span, CVal[]>();
  inspectBindings(program, (span, value) => {
    if (!span.file) {
      const list = values.get(span) ?? [];
      list.push(value);
      values.set(span, list);
    }
  });
  return values;
};

type SymbolIndex = {
  globals: Scope;
  locals: Map<number, SymbolInfo>;
  offset: (span: Span) => number;
  docs: (span: Span) => string;
};

const collectTypes = (program: Program, { globals, locals, offset, docs }: SymbolIndex) => {
  const enums = new Map<string, Map<number, string>>();
  const variants = new Map<string, SymbolInfo | undefined>();
  for (const item of program.items) {
    if (item.k === "enum") {
      const names = new Map<number, string>();
      enums.set(item.name, names);
      let next = 0;
      const members = item.variants.map((variant) => {
        const member = variant.name + (variant.value === undefined ? "" : ` = ${variant.value}`);
        const title = `${item.name}.${variant.name}`;
        const info = { title, signature: `${item.name}.${member}`, markdown: variant.doc ?? docs(item.span) };
        globals.set(title, info);
        locals.set(offset(variant.span), info);
        variants.set(variant.name, variants.has(variant.name) ? undefined : info);
        const value = variant.value ?? next;
        names.set(value, variant.name);
        next = value + 1;
        return member;
      });
      globals.set(item.name, { title: item.name, signature: `enum ${item.name} { ${members.join(", ")} }`, markdown: docs(item.span), docId: guideId("values") });
    } else if (item.k === "struct") {
      const fields = item.fields.map((field) => field.type ? `${field.name}: ${annotation(field.type)}` : field.name);
      globals.set(item.name, { title: item.name, signature: `struct ${item.name} { ${fields.join(", ")} }`, markdown: docs(item.span), docId: guideId("structs") });
    }
  }
  for (const [name, info] of variants) {
    if (info && !globals.has(name)) {
      globals.set(name, info);
    }
  }
  return enums;
};

const collectLocals = (program: Program, values: Map<Span, CVal[]>, { globals, locals, offset, docs }: SymbolIndex): void => {
  const bind = (scope: Scope, name: string, span: Span, prefix: string, type?: TypeExpr): void => {
    const inferred = [...new Set(values.get(span)?.map(valueType))].join(" | ");
    const detail = type ? annotation(type) : inferred;
    const info = { title: name, signature: `${prefix}${name}${detail ? `: ${detail}` : ""}`, markdown: docs(span) };
    locals.set(offset(span), info);
    scope.set(name, info);
  };
  const pattern = (scope: Scope, p: Pattern, prefix: string): void => {
    if (p.k === "name" && (prefix || values.has(p.span) || !globals.has(p.name))) {
      bind(scope, p.name, p.span, prefix);
    } else if (p.k === "tuple" || p.k === "struct") {
      p.items.forEach((item) => pattern(scope, item, prefix));
    } else if (p.k === "or") {
      p.alts.forEach((item) => pattern(scope, item, prefix));
    }
  };
  const params = (scope: Scope, list: Param[]): Scope => {
    const inner = new Map(scope);
    list.forEach((param) => bind(inner, param.name, param.span, "", param.type));
    return inner;
  };
  const walk = (expr: Expr | undefined, scope: Scope): void => {
    if (!expr) {
      return;
    }
    const visit = (child: Expr | undefined) => walk(child, scope);
    switch (expr.k) {
      case "name": {
        const info = scope.get(expr.name);
        if (info) {
          locals.set(offset(expr.span), info);
        }
        break;
      }
      case "block": {
        const inner = new Map(scope);
        for (const stmt of expr.stmts) {
          switch (stmt.k) {
            case "let": walk(stmt.value, inner); pattern(inner, stmt.pattern, "let "); break;
            case "assign": walk(stmt.target, inner); walk(stmt.value, inner); break;
            case "expr": walk(stmt.expr, inner); break;
            case "sleep": walk(stmt.seconds, inner); break;
            case "wait": walk(stmt.cond, inner); break;
          }
        }
        walk(expr.result, inner);
        break;
      }
      case "match":
        visit(expr.subject);
        for (const arm of expr.arms) {
          const inner = new Map(scope);
          pattern(inner, arm.pattern, "");
          walk(arm.guard, inner);
          walk(arm.body, inner);
        }
        break;
      case "lambda": walk(expr.body, params(scope, expr.params)); break;
      case "call": visit(expr.callee); expr.args.forEach(visit); break;
      case "field": visit(expr.target); break;
      case "index": visit(expr.target); visit(expr.index); break;
      case "binary": visit(expr.left); visit(expr.right); break;
      case "unary": visit(expr.operand); break;
      case "if": visit(expr.cond); visit(expr.then); visit(expr.else); break;
      case "tuple":
      case "array": expr.items.forEach(visit); break;
    }
  };
  for (const item of program.items) {
    if (item.k === "fn" || item.k === "impl") {
      for (const fn of item.k === "fn" ? [item] : item.fns) {
        walk(fn.body, params(new Map(), fn.params));
      }
    } else if (item.k === "const") {
      walk(item.value, new Map());
    }
  }
};

export const sourceSymbols = (source: string) => {
  const globals: Scope = new Map();
  const locals = new Map<number, SymbolInfo>();
  const starts = [0, ...Array.from(source.matchAll(/\n/g), (match) => match.index + 1)];
  const offset = (span: Span) => (starts[span.line - 1] ?? 0) + span.col - 1;
  const docAt = docLookup(source);
  const docs = (span: Span) => docAt(span.line) ?? `Declared on line ${span.line}.`;
  const index = { globals, locals, offset, docs };
  try {
    const program = parseDeclarations(source);
    const enums = collectTypes(program, index);
    const values = inferredValues(program);
    for (const item of program.items) {
      if (item.k !== "const") {
        continue;
      }
      const value = values.get(item.span)?.[0];
      const expression = source.slice(offset(item.start), offset(item.end)).replace(/"[^"]*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (part) => part.startsWith("/") ? " " : part).trim();
      const result = value && constantText(value, enums);
      const signature = `const ${item.name}${value ? `: ${valueType(value)}` : ""} = ${expression}`;
      const markdown = (result && result !== expression ? `Result: \`${result}\`\n\n` : "") + docs(item.span);
      globals.set(item.name, { title: item.name, signature, markdown });
    }
    collectLocals(program, values, index);
  } catch (error) {
    if (!(error instanceof CompileError)) {
      throw error;
    }
  }
  return { globals, locals };
};
