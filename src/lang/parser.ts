import { CompileError, type DeviceBinding, type EnumVariant, type Expr, type FnItem, type ImportName, type Item, type MatchArm, type Param, type Pattern, type Program, type Span, type Stmt, type TypeExpr } from "./ast";
import { lex, type Token } from "./lexer";

const BINARY_LEVELS: string[][] = [["or", "||"], ["and", "&&"], ["==", "!=", "<", "<=", ">", ">="], ["|"], ["^"], ["&"], ["<<", ">>", ">>>"], ["+", "-"], ["*", "/", "%"]];
const NORMALIZED: Record<string, string> = { "||": "or", "&&": "and", "!": "not" };
const CONTINUATION_OPS = new Set(["or", "||", "and", "&&", "==", "!=", "<", "<=", ">", ">=", "|", "^", "&", "*", "/", "%"]);
const STATEMENT_KEYWORDS = new Set(["let", "yield", "sleep", "wait", "halt"]);

export const docLookup = (source: string): ((line: number) => string | undefined) => {
  const lines = source.split("\n");
  return (line) => {
    const docs: string[] = [];
    for (let n = line - 2; n >= 0; --n) {
      const doc = /^\s*\/\/\/(?!\/) ?(.*)$/.exec(lines[n] ?? "");
      if (!doc) {
        break;
      }
      docs.unshift(doc[1] ?? "");
    }
    return docs.length > 0 ? docs.join("\n") : undefined;
  };
};

export const parse = (source: string, file?: string): Program => new Parser(lex(source, file), docLookup(source)).program();

export const parseDeclarations = (source: string): Program => new Parser(lex(source), docLookup(source)).program(true);

class Parser {
  private pos = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly docAt: (line: number) => string | undefined,
  ) {}

  private peek(offset = 0): Token {
    const token = this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
    if (!token) {
      throw new CompileError("unexpected end of input");
    }
    return token;
  }

  private next(): Token {
    const token = this.peek();
    if (this.pos < this.tokens.length - 1) {
      ++this.pos;
    }
    return token;
  }

  private isOp(value: string, offset = 0): boolean {
    const token = this.peek(offset);
    return token.t === "op" && token.value === value;
  }

  private isId(value: string, offset = 0): boolean {
    const token = this.peek(offset);
    return token.t === "id" && token.value === value;
  }

  private eatOp(value: string): boolean {
    if (this.isOp(value)) {
      this.next();
      return true;
    }
    return false;
  }

  private eatId(value: string): boolean {
    if (this.isId(value)) {
      this.next();
      return true;
    }
    return false;
  }

  private expectOp(value: string): Span {
    const token = this.next();
    if (token.t !== "op" || token.value !== value) {
      throw new CompileError(`expected '${value}' but found ${describe(token)}`, token.span);
    }
    return token.span;
  }

  private ident(): { name: string; span: Span } {
    const token = this.next();
    if (token.t !== "id") {
      throw new CompileError(`expected identifier but found ${describe(token)}`, token.span);
    }
    return { name: token.value, span: token.span };
  }

  private afterNewlines<T>(parse: () => T): T {
    this.skipNewlines();
    return parse();
  }

  private skipNewlines(): void {
    while (this.peek().t === "nl" || this.isOp(";")) {
      this.next();
    }
  }

  program(allowIncomplete = false): Program {
    const items: Item[] = [];
    this.skipNewlines();
    while (this.peek().t !== "eof") {
      try {
        items.push(this.item());
      } catch (error) {
        if (!allowIncomplete || !(error instanceof CompileError)) {
          throw error;
        }
        break;
      }
      this.skipNewlines();
    }
    return { items };
  }

  private item(): Item {
    const token = this.peek();
    if (token.t !== "id") {
      throw new CompileError(`expected a declaration but found ${describe(token)}`, token.span);
    }
    switch (token.value) {
      case "enum":
        return this.enumItem();
      case "const": {
        this.next();
        const { name, span } = this.ident();
        this.expectOp("=");
        this.skipNewlines();
        const start = this.peek().span;
        const value = this.expr();
        return { k: "const", name, value, start, end: this.peek().span, doc: this.docAt(token.span.line), span };
      }
      case "prefab":
        return this.prefabItem();
      case "device":
      case "devices":
        return this.deviceItem();
      case "fn":
        return this.fnItem();
      case "import":
        return this.importItem();
      case "struct":
        return this.structItem();
      case "impl":
        return this.implItem();
      default:
        throw new CompileError(`unknown declaration '${token.value}'`, token.span);
    }
  }

  private implItem(): Item {
    this.next();
    const { name, span } = this.ident();
    this.expectOp("{");
    this.skipNewlines();
    const fns: FnItem[] = [];
    while (!this.isOp("}")) {
      if (!this.isId("fn")) {
        throw new CompileError(`expected 'fn' inside impl ${name}`, this.peek().span);
      }
      const item = this.fnItem();
      if (item.k === "fn") {
        fns.push(item);
      }
      this.skipNewlines();
    }
    this.expectOp("}");
    return { k: "impl", name, fns, span };
  }

  private structItem(): Item {
    this.next();
    const { name, span } = this.ident();
    this.expectOp("{");
    this.skipNewlines();
    const fields: { name: string; type?: TypeExpr; span: Span }[] = [];
    while (!this.isOp("}")) {
      const field = this.ident();
      const type = this.eatOp(":") ? this.typeExpr() : undefined;
      fields.push({ name: field.name, type, span: field.span });
      this.skipNewlines();
      if (!this.eatOp(",")) {
        break;
      }
      this.skipNewlines();
    }
    this.skipNewlines();
    this.expectOp("}");
    return { k: "struct", name, fields, span };
  }

  private importItem(): Item {
    const span = this.next().span;
    const path = [this.ident().name];
    while (this.eatOp(".")) {
      if (this.eatOp("*")) {
        return { k: "import", path, names: "all", span };
      }
      if (this.isOp("{")) {
        return { k: "import", path, names: this.importNames(), span };
      }
      path.push(this.ident().name);
    }
    const alias = this.eatId("as") ? this.ident().name : undefined;
    return { k: "import", path, alias, span };
  }

  private importNames(): ImportName[] {
    this.expectOp("{");
    const names: ImportName[] = [];
    this.skipNewlines();
    while (!this.isOp("}")) {
      const { name, span } = this.ident();
      const alias = this.eatId("as") ? this.ident().name : undefined;
      names.push({ name, alias, span });
      this.skipNewlines();
      if (!this.eatOp(",")) {
        break;
      }
      this.skipNewlines();
    }
    this.expectOp("}");
    return names;
  }

  private prefabItem(): Item {
    const keyword = this.next();
    const { name: prefab, span } = this.ident();
    const title = this.next();
    if (title.t !== "str") {
      throw new CompileError(`expected the display name of ${prefab} in quotes, found ${describe(title)}`, title.span);
    }
    const hash = this.eatOp("=") ? this.signedNumber() : undefined;
    const doc = this.docAt(keyword.span.line);
    if (!this.eatOp("{")) {
      return { k: "prefab", prefab, title: title.value, hash, doc, span };
    }
    const logic = { read: new Array<string>(), write: new Array<string>(), slots: 0 };
    this.skipNewlines();
    while (!this.eatOp("}")) {
      const field = this.ident();
      if (field.name === "slots") {
        logic.slots = this.signedNumber();
      } else if (field.name === "read" || field.name === "write") {
        const list = field.name === "read" ? logic.read : logic.write;
        list.push(this.ident().name);
        while (this.eatOp(",")) {
          this.skipNewlines();
          list.push(this.ident().name);
        }
      } else {
        throw new CompileError(`expected read, write or slots in prefab ${prefab}, found '${field.name}'`, field.span);
      }
      this.skipNewlines();
    }
    return { k: "prefab", prefab, title: title.value, hash, logic, doc, span };
  }

  private enumItem(): Item {
    const keyword = this.next();
    const { name, span } = this.ident();
    this.expectOp("{");
    this.skipNewlines();
    const variants: EnumVariant[] = [];
    while (!this.isOp("}")) {
      const variant = this.ident();
      const value = this.eatOp("=") ? this.signedNumber() : undefined;
      variants.push({ name: variant.name, value, doc: this.docAt(variant.span.line), span: variant.span });
      this.skipNewlines();
      if (!this.eatOp(",")) {
        break;
      }
      this.skipNewlines();
    }
    this.skipNewlines();
    this.expectOp("}");
    return { k: "enum", name, variants, doc: this.docAt(keyword.span.line), span };
  }

  private deviceItem(): Item {
    const keyword = this.next();
    const batch = keyword.t === "id" && keyword.value === "devices";
    const { name, span } = this.ident();
    this.expectOp(":");
    const type = this.ident().name;
    let binding: DeviceBinding;
    if (batch) {
      if (this.eatId("named")) {
        const token = this.next();
        if (token.t !== "str") {
          throw new CompileError("expected a device name string", token.span);
        }
        binding = { k: "batch", name: token.value };
      } else {
        binding = { k: "batch" };
      }
    } else if (this.eatId("at")) {
      const pin = this.ident();
      if (pin.name === "db" || pin.name === "self") {
        binding = { k: "self" };
      } else {
        const match = /^d([0-5])$/.exec(pin.name);
        if (!match?.[1]) {
          throw new CompileError(`expected a pin d0..d5 or db, found '${pin.name}'`, pin.span);
        }
        binding = { k: "pin", pin: Number(match[1]) };
      }
    } else if (this.eatId("id")) {
      binding = { k: "reference", id: this.expr() };
    } else {
      throw new CompileError("expected 'at dN' or 'id <reference>' after device type", span);
    }
    return { k: "device", name, type, binding, span };
  }

  private fnItem(): Item {
    this.next();
    const { name, span } = this.ident();
    const params = this.params();
    const ret = this.eatOp(":") ? this.typeExpr() : undefined;
    const body = this.eatOp("=") ? this.afterNewlines(() => this.expr()) : this.block();
    return { k: "fn", name, params, ret, body, span };
  }

  private params(): Param[] {
    this.expectOp("(");
    const params: Param[] = [];
    while (!this.isOp(")")) {
      const { name, span } = this.ident();
      const type = this.eatOp(":") ? this.typeExpr() : undefined;
      const init = this.eatOp("=") ? this.expr() : undefined;
      params.push({ name, type, init, span });
      if (!this.eatOp(",")) {
        break;
      }
    }
    this.expectOp(")");
    return params;
  }

  private typeExpr(): TypeExpr {
    if (this.isId("fn") && this.isOp("(", 1)) {
      const span = this.next().span;
      this.expectOp("(");
      const params: TypeExpr[] = [];
      while (!this.isOp(")")) {
        params.push(this.typeExpr());
        if (!this.eatOp(",")) {
          break;
        }
      }
      this.expectOp(")");
      const ret = this.eatOp("->") ? this.typeExpr() : undefined;
      return { k: "fn", params, ret, span };
    }
    if (this.isOp("[")) {
      const span = this.expectOp("[");
      const item = this.typeExpr();
      this.expectOp("]");
      return { k: "array", item, span };
    }
    if (this.isOp("(")) {
      const span = this.expectOp("(");
      const items: TypeExpr[] = [];
      while (!this.isOp(")")) {
        items.push(this.typeExpr());
        if (!this.eatOp(",")) {
          break;
        }
      }
      this.expectOp(")");
      return { k: "tuple", items, span };
    }
    const { name, span } = this.ident();
    return { k: "named", name, span };
  }

  private block(): Expr {
    const span = this.expectOp("{");
    const stmts: Stmt[] = [];
    let result: Expr | undefined;
    this.skipNewlines();
    while (!this.isOp("}")) {
      const stmt = this.stmt();
      this.skipNewlines();
      if (this.isOp("}") && stmt.k === "expr") {
        result = stmt.expr;
        break;
      }
      stmts.push(stmt);
    }
    this.expectOp("}");
    return { k: "block", stmts, result, span };
  }

  private stmt(): Stmt {
    const token = this.peek();
    const span = token.span;
    if (token.t === "id" && STATEMENT_KEYWORDS.has(token.value)) {
      this.next();
      switch (token.value) {
        case "let": {
          const pattern = this.pattern();
          this.expectOp("=");
          return { k: "let", pattern, value: this.afterNewlines(() => this.expr()), span };
        }
        case "yield":
          return { k: "yield", span };
        case "halt":
          return { k: "halt", span };
        case "sleep":
          return { k: "sleep", seconds: this.expr(), span };
        case "wait": {
          this.eatId("until");
          return { k: "wait", cond: this.expr(), span };
        }
      }
    }
    const expr = this.expr();
    if (this.eatOp("<-")) {
      return { k: "assign", target: expr, value: this.afterNewlines(() => this.expr()), span };
    }
    return { k: "expr", expr, span };
  }

  expr(): Expr {
    if (this.isId("fn") && this.isOp("(", 1)) {
      const span = this.next().span;
      const params = this.params();
      this.expectOp("=>");
      return { k: "lambda", params, body: this.afterNewlines(() => this.expr()), span };
    }
    return this.binary(0);
  }

  private binaryOp(level: number): string | undefined {
    const ops = BINARY_LEVELS[level];
    let ahead = 0;
    while (this.peek(ahead).t === "nl") {
      ++ahead;
    }
    const continued = this.peek(ahead);
    if (ahead > 0 && ops && (continued.t === "op" || continued.t === "id") && ops.includes(continued.value) && CONTINUATION_OPS.has(continued.value)) {
      this.pos += ahead;
    }
    const token = this.peek();
    if (!ops || (token.t !== "op" && token.t !== "id")) {
      return undefined;
    }
    return ops.includes(token.value) ? token.value : undefined;
  }

  private binary(level: number): Expr {
    if (level >= BINARY_LEVELS.length) {
      return this.unary();
    }
    if (level === 2 && (this.isId("not") || this.isOp("!"))) {
      const span = this.next().span;
      return { k: "unary", op: "not", operand: this.binary(level), span };
    }
    let left = this.binary(level + 1);
    for (let op = this.binaryOp(level); op; op = this.binaryOp(level)) {
      const span = this.next().span;
      this.skipNewlines();
      const right = this.binary(level + 1);
      left = { k: "binary", op: NORMALIZED[op] ?? op, left, right, span };
      if (level === 2) {
        break;
      }
    }
    return left;
  }

  private unary(): Expr {
    if (this.isOp("-") || this.isOp("~")) {
      const token = this.next();
      const op = token.t === "op" ? token.value : "-";
      const operand = this.unary();
      if (op === "-" && operand.k === "num") {
        return { ...operand, value: -operand.value };
      }
      return { k: "unary", op, operand, span: token.span };
    }
    return this.power();
  }

  private power(): Expr {
    const base = this.postfix();
    if (this.isOp("**")) {
      const span = this.next().span;
      return { k: "binary", op: "**", left: base, right: this.unary(), span };
    }
    return base;
  }

  private postfix(): Expr {
    let expr = this.primary();
    for (;;) {
      if (this.isOp("(")) {
        const span = this.expectOp("(");
        const args: Expr[] = [];
        const names: (string | undefined)[] = [];
        while (!this.isOp(")")) {
          const named = this.peek().t === "id" && this.isOp(":", 1) ? this.ident().name : undefined;
          if (named !== undefined) {
            this.expectOp(":");
          }
          names.push(named);
          args.push(this.isOp("_") && (this.isOp(",", 1) || this.isOp(")", 1)) ? { k: "hole", span: this.next().span } : this.expr());
          if (!this.eatOp(",")) {
            break;
          }
        }
        this.expectOp(")");
        expr = names.some((n) => n !== undefined) ? { k: "call", callee: expr, args, names, span } : { k: "call", callee: expr, args, span };
      } else if (this.isOp("[")) {
        const span = this.expectOp("[");
        const index = this.expr();
        this.expectOp("]");
        expr = { k: "index", target: expr, index, span };
      } else if (this.isOp(".") && this.peek(1).t === "id") {
        const span = this.next().span;
        expr = { k: "field", target: expr, name: this.ident().name, span };
      } else {
        return expr;
      }
    }
  }

  private primary(): Expr {
    const token = this.peek();
    const span = token.span;
    if (token.t === "num") {
      this.next();
      return { k: "num", value: token.value, span };
    }
    if (token.t === "str") {
      this.next();
      return { k: "str", value: token.value, span };
    }
    if (this.isOp("{")) {
      return this.block();
    }
    if (this.isOp("_")) {
      this.next();
      return { k: "hole", span };
    }
    if (this.isOp("[")) {
      this.next();
      const items: Expr[] = [];
      while (!this.isOp("]")) {
        items.push(this.expr());
        if (!this.eatOp(",")) {
          break;
        }
      }
      this.expectOp("]");
      return { k: "array", items, span };
    }
    if (this.isOp("(")) {
      this.next();
      const items: Expr[] = [];
      while (!this.isOp(")")) {
        items.push(this.expr());
        if (!this.eatOp(",")) {
          break;
        }
      }
      this.expectOp(")");
      const [first] = items;
      return items.length === 1 && first ? first : { k: "tuple", items, span };
    }
    if (token.t === "id") {
      switch (token.value) {
        case "true":
        case "false":
          this.next();
          return { k: "bool", value: token.value === "true", span };
        case "if":
          return this.ifExpr();
        case "match":
          return this.matchExpr();
      }
      this.next();
      return { k: "name", name: token.value, span };
    }
    throw new CompileError(`unexpected ${describe(token)}`, span);
  }

  private ifExpr(): Expr {
    const span = this.next().span;
    const cond = this.expr();
    const then = this.block();
    const save = this.pos;
    this.skipNewlines();
    if (!this.eatId("else")) {
      this.pos = save;
      return { k: "if", cond, then, span };
    }
    const otherwise = this.isId("if") ? this.ifExpr() : this.block();
    return { k: "if", cond, then, else: otherwise, span };
  }

  private matchExpr(): Expr {
    const span = this.next().span;
    const subject = this.expr();
    this.expectOp("{");
    this.skipNewlines();
    const arms: MatchArm[] = [];
    while (!this.isOp("}")) {
      const armSpan = this.peek().span;
      const pattern = this.pattern();
      const guard = this.eatId("if") ? this.expr() : undefined;
      this.expectOp("=>");
      this.skipNewlines();
      arms.push({ pattern, guard, body: this.expr(), span: armSpan });
      this.skipNewlines();
      this.eatOp(",");
      this.skipNewlines();
    }
    this.expectOp("}");
    return { k: "match", subject, arms, span };
  }

  private pattern(): Pattern {
    const first = this.simplePattern();
    if (!this.isOp("|")) {
      return first;
    }
    const alts = [first];
    while (this.eatOp("|")) {
      alts.push(this.simplePattern());
    }
    return { k: "or", alts, span: first.span };
  }

  private simplePattern(): Pattern {
    const token = this.peek();
    const span = token.span;
    if (this.eatOp("_")) {
      return { k: "wild", span };
    }
    if (this.isOp("(")) {
      this.next();
      const items: Pattern[] = [];
      while (!this.isOp(")")) {
        items.push(this.pattern());
        if (!this.eatOp(",")) {
          break;
        }
      }
      this.expectOp(")");
      return { k: "tuple", items, span };
    }
    if (token.t === "num" || this.isOp("-")) {
      const value = this.signedNumber();
      if (this.isOp("..") || this.isOp("..=")) {
        const rangeOp = this.next();
        const inclusive = rangeOp.t === "op" && rangeOp.value === "..=";
        return { k: "range", lo: value, hi: this.signedNumber(), inclusive, span };
      }
      return { k: "num", value, span };
    }
    if (token.t === "id") {
      this.next();
      if (token.value === "true" || token.value === "false") {
        return { k: "bool", value: token.value === "true", span };
      }
      if (this.eatOp(".")) {
        return { k: "qualified", type: token.value, name: this.ident().name, span };
      }
      if (this.isOp("(")) {
        this.next();
        const items: Pattern[] = [];
        const names: (string | undefined)[] = [];
        while (!this.isOp(")")) {
          const named = this.peek().t === "id" && this.isOp(":", 1) ? this.ident().name : undefined;
          if (named !== undefined) {
            this.expectOp(":");
          }
          names.push(named);
          items.push(this.pattern());
          if (!this.eatOp(",")) {
            break;
          }
        }
        this.expectOp(")");
        return { k: "struct", name: token.value, items, names, span };
      }
      return { k: "name", name: token.value, span };
    }
    throw new CompileError(`unexpected ${describe(token)} in pattern`, span);
  }

  private signedNumber(): number {
    const negative = this.eatOp("-");
    const token = this.next();
    if (token.t !== "num") {
      throw new CompileError(`expected a number but found ${describe(token)}`, token.span);
    }
    return negative ? -token.value : token.value;
  }
}

const describe = (token: Token): string => {
  switch (token.t) {
    case "eof":
      return "end of input";
    case "nl":
      return "end of line";
    case "num":
      return `number ${token.value}`;
    case "str":
      return `string "${token.value}"`;
    default:
      return `'${token.value}'`;
  }
};
