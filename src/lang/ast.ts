export type Span = { line: number; col: number; file?: string };

export class CompileError extends Error {
  constructor(
    message: string,
    readonly span?: Span,
  ) {
    super(span ? `${span.file ? `${span.file}:` : ""}${span.line}:${span.col}: ${message}` : message);
  }
}

export type TypeExpr = { k: "named"; name: string; span: Span } | { k: "tuple"; items: TypeExpr[]; span: Span } | { k: "fn"; params: TypeExpr[]; ret?: TypeExpr; span: Span } | { k: "array"; item: TypeExpr; span: Span };

export type Param = { name: string; type?: TypeExpr; init?: Expr; span: Span };

export type Pattern =
  | { k: "wild"; span: Span }
  | { k: "name"; name: string; span: Span }
  | { k: "qualified"; type: string; name: string; span: Span }
  | { k: "num"; value: number; span: Span }
  | { k: "bool"; value: boolean; span: Span }
  | { k: "range"; lo: number; hi: number; inclusive: boolean; span: Span }
  | { k: "tuple"; items: Pattern[]; span: Span }
  | { k: "struct"; name: string; items: Pattern[]; names: (string | undefined)[]; span: Span }
  | { k: "or"; alts: Pattern[]; span: Span };

export type MatchArm = { pattern: Pattern; guard?: Expr; body: Expr; span: Span };

export type Expr =
  | { k: "num"; value: number; span: Span }
  | { k: "bool"; value: boolean; span: Span }
  | { k: "str"; value: string; span: Span }
  | { k: "name"; name: string; span: Span }
  | { k: "field"; target: Expr; name: string; span: Span }
  | { k: "call"; callee: Expr; args: Expr[]; names?: (string | undefined)[]; span: Span }
  | { k: "unary"; op: string; operand: Expr; span: Span }
  | { k: "binary"; op: string; left: Expr; right: Expr; span: Span }
  | { k: "if"; cond: Expr; then: Expr; else?: Expr; span: Span }
  | { k: "match"; subject: Expr; arms: MatchArm[]; span: Span }
  | { k: "block"; stmts: Stmt[]; result?: Expr; span: Span }
  | { k: "lambda"; params: Param[]; body: Expr; span: Span }
  | { k: "tuple"; items: Expr[]; span: Span }
  | { k: "array"; items: Expr[]; span: Span }
  | { k: "index"; target: Expr; index: Expr; span: Span }
  | { k: "hole"; span: Span };

export type Stmt =
  | { k: "let"; pattern: Pattern; value: Expr; span: Span }
  | { k: "assign"; target: Expr; value: Expr; span: Span }
  | { k: "yield"; span: Span }
  | { k: "sleep"; seconds: Expr; span: Span }
  | { k: "wait"; cond: Expr; span: Span }
  | { k: "halt"; span: Span }
  | { k: "expr"; expr: Expr; span: Span };

export type DeviceBinding =
  | { k: "pin"; pin: number }
  | { k: "self" }
  | { k: "reference"; id: Expr }
  | { k: "batch"; name?: string };

export type EnumVariant = { name: string; value?: number; doc?: string; span: Span };

export type PrefabLogic = { read: string[]; write: string[]; slots: number };

export type ImportName = { name: string; alias?: string; span: Span };

export type Item =
  | { k: "import"; path: string[]; alias?: string; names?: ImportName[] | "all"; span: Span }
  | { k: "enum"; name: string; variants: EnumVariant[]; doc?: string; span: Span }
  | { k: "const"; name: string; value: Expr; start: Span; end: Span; doc?: string; span: Span }
  | { k: "prefab"; prefab: string; title: string; hash?: number; logic?: PrefabLogic; doc?: string; span: Span }
  | { k: "device"; name: string; type: string; binding: DeviceBinding; span: Span }
  | { k: "fn"; name: string; params: Param[]; ret?: TypeExpr; body: Expr; span: Span }
  | { k: "struct"; name: string; fields: { name: string; type?: TypeExpr; span: Span }[]; span: Span }
  | { k: "impl"; name: string; fns: FnItem[]; span: Span };

export type FnItem = { k: "fn"; name: string; params: Param[]; ret?: TypeExpr; body: Expr; span: Span };

export type Program = { items: Item[] };
