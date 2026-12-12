import { CompileError, type Span } from "./ast";

export type Token = { t: "num"; value: number; span: Span } | { t: "str"; value: string; span: Span } | { t: "id"; value: string; span: Span } | { t: "op"; value: string; span: Span } | { t: "nl"; span: Span } | { t: "eof"; span: Span };

const OPERATORS = [">>>", "<<", ">>", "<=", ">=", "==", "!=", "<-", "=>", "->", "..=", "..", "&&", "||", "**", "+", "-", "*", "/", "%", "<", ">", "=", "(", ")", "{", "}", "[", "]", ",", ".", ":", ";", "|", "&", "^", "~", "!", "_"];

const parseNumber = (text: string): number => {
  const clean = text.replace(/_/g, "");
  if (/^0x/i.test(clean)) {
    return Number.parseInt(clean.slice(2), 16);
  }
  if (/^0b/i.test(clean)) {
    return Number.parseInt(clean.slice(2), 2);
  }
  return Number(clean);
};

export const lex = (source: string, file?: string): Token[] => {
  const tokens: Token[] = [];
  let pos = 0;
  let line = 1;
  let col = 1;
  const brackets: string[] = [];
  const advance = (count: number): void => {
    for (let n = 0; n < count; ++n) {
      if (source[pos] === "\n") {
        ++line;
        col = 1;
      } else {
        ++col;
      }
      ++pos;
    }
  };
  while (pos < source.length) {
    const ch = source[pos] ?? "";
    const span: Span = file === undefined ? { line, col } : { line, col, file };
    if (ch === "\n") {
      const top = brackets[brackets.length - 1];
      if (top !== "(" && top !== "[") {
        tokens.push({ t: "nl", span });
      }
      advance(1);
      continue;
    }
    if (/\s/.test(ch)) {
      advance(1);
      continue;
    }
    if (source.startsWith("//", pos)) {
      while (pos < source.length && source[pos] !== "\n") {
        advance(1);
      }
      continue;
    }
    if (source.startsWith("/*", pos)) {
      const end = source.indexOf("*/", pos + 2);
      advance((end < 0 ? source.length : end + 2) - pos);
      continue;
    }
    const rest = source.slice(pos);
    const number = /^(0x[0-9a-fA-F_]+|0b[01_]+|(\d[\d_]*\.?[\d_]*|\.\d[\d_]*)([eE][-+]?\d+)?)/.exec(rest);
    if (number?.[0] && !(number[0].endsWith(".") && rest[number[0].length] === ".")) {
      tokens.push({ t: "num", value: parseNumber(number[0]), span });
      advance(number[0].length);
      continue;
    }
    if (number?.[0]) {
      const integer = number[0].slice(0, -1);
      tokens.push({ t: "num", value: parseNumber(integer), span });
      advance(integer.length);
      continue;
    }
    const identifier = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
    if (identifier?.[0] && identifier[0] !== "_") {
      tokens.push({ t: "id", value: identifier[0], span });
      advance(identifier[0].length);
      continue;
    }
    if (ch === '"') {
      const end = source.indexOf('"', pos + 1);
      if (end < 0) {
        throw new CompileError("unterminated string", span);
      }
      tokens.push({ t: "str", value: source.slice(pos + 1, end), span });
      advance(end + 1 - pos);
      continue;
    }
    const op = OPERATORS.find((o) => source.startsWith(o, pos));
    if (!op) {
      throw new CompileError(`unexpected character '${ch}'`, span);
    }
    if (op === "(" || op === "[" || op === "{") {
      brackets.push(op);
    } else if (op === ")" || op === "]" || op === "}") {
      brackets.pop();
    }
    tokens.push({ t: "op", value: op, span });
    advance(op.length);
  }
  tokens.push({ t: "eof", span: file === undefined ? { line, col } : { line, col, file } });
  return tokens;
};
