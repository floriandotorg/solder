import { HighlightStyle, StreamLanguage, syntaxHighlighting, type StringStream } from "@codemirror/language";
import { tags } from "@lezer/highlight";

const KEYWORDS = new Set(["fn", "let", "match", "if", "else", "enum", "struct", "impl", "const", "prefab", "device", "devices", "import", "as", "yield", "sleep", "wait", "halt", "and", "or", "not", "at", "id", "named", "self"]);
const BUILTINS = new Set(["abs", "sqrt", "round", "trunc", "ceil", "floor", "exp", "log", "sin", "cos", "tan", "asin", "acos", "atan", "atan2", "pow", "sgn", "min", "max", "clamp", "lerp", "isnan", "approx", "rand", "num", "bits", "hash", "str", "range", "repeat", "num", "bool"]);

type SolderState = { inBlockComment: boolean; afterDot: boolean; afterFn: boolean; depth: number; continued: boolean };

const CONTINUATION = new Set(["=", "=>", "<-", "+", "-", "*", "/", "%", "**", "==", "!=", "<", "<=", ">", ">=", "&", "|", "^", "<<", ">>", ">>>", "and", "or", "not"]);

const blockComment = (stream: StringStream, state: SolderState): string => {
  while (!stream.eol()) {
    if (stream.match("*/")) {
      state.inBlockComment = false;
      return "comment";
    }
    stream.next();
  }
  return "comment";
};

const trackLevel = (style: string | null, text: string, state: SolderState): void => {
  if (style === "comment" || text.trim() === "") {
    return;
  }
  if (text === "{" || text === "(" || text === "[") {
    ++state.depth;
  } else if (text === "}" || text === ")" || text === "]") {
    state.depth = Math.max(0, state.depth - 1);
  }
  state.continued = style !== "string" && CONTINUATION.has(text);
};

const solderToken = (stream: StringStream, state: SolderState): string | null => {
  if (state.inBlockComment) {
    return blockComment(stream, state);
  }
  if (stream.eatSpace()) {
    return null;
  }
  if (stream.match("//")) {
    stream.skipToEnd();
    return "comment";
  }
  if (stream.match("/*")) {
    state.inBlockComment = true;
    return blockComment(stream, state);
  }
  const afterDot = state.afterDot;
  const afterFn = state.afterFn;
  state.afterDot = false;
  state.afterFn = false;
  if (stream.match(/^"[^"]*"?/)) {
    return "string";
  }
  if (stream.match(/^(0x[0-9a-fA-F_]+|0b[01_]+|\d[\d_]*(\.\d[\d_]*)?([eE][-+]?\d+)?)/)) {
    return "number";
  }
  const word = stream.match(/^[A-Za-z_]\w*/);
  if (word && typeof word !== "boolean") {
    const text = word[0];
    if (afterDot) {
      return "propertyName";
    }
    if (text === "fn") {
      state.afterFn = true;
      return "keyword";
    }
    if (KEYWORDS.has(text)) {
      return "keyword";
    }
    if (text === "true" || text === "false") {
      return "bool";
    }
    if (afterFn) {
      return "variableName.definition";
    }
    if (BUILTINS.has(text)) {
      return "variableName.standard";
    }
    return /^[A-Z]/.test(text) ? "typeName" : "variableName";
  }
  if (stream.match(".") && !stream.match(".")) {
    state.afterDot = true;
    return "punctuation";
  }
  if (stream.match(/^(<-|=>|->|\.\.=|\.\.|==|!=|<=|>=|\*\*|<<|>>>|>>|[-+*/%<>=|&^~!])/)) {
    return "operator";
  }
  stream.next();
  return "punctuation";
};

export const solder = StreamLanguage.define<SolderState>({
  name: "solder",
  startState: () => ({ inBlockComment: false, afterDot: false, afterFn: false, depth: 0, continued: false }),
  token: (stream, state) => {
    const style = solderToken(stream, state);
    trackLevel(style, stream.current(), state);
    return style;
  },
  indent: (state, textAfter, context) => {
    const closing = /^\s*[}\])]/.test(textAfter);
    const level = Math.max(0, state.depth - (closing ? 1 : 0)) + (state.continued && !closing ? 1 : 0);
    return level * context.unit;
  },
  languageData: {
    commentTokens: { line: "//", block: { open: "/*", close: "*/" } },
    closeBrackets: { brackets: ["(", "[", "{", '"'] },
    indentOnInput: /^\s*[}\])]$/,
  },
});

export const ic10 = StreamLanguage.define<{ start: boolean }>({
  name: "ic10",
  startState: () => ({ start: true }),
  token: (stream, state) => {
    if (stream.sol()) {
      state.start = true;
    }
    if (stream.eatSpace()) {
      return null;
    }
    if (stream.match("#")) {
      stream.skipToEnd();
      return "comment";
    }
    const start = state.start;
    state.start = false;
    if (start && stream.match(/^[a-z]+/)) {
      return "keyword";
    }
    if (stream.match(/^(r+(1[0-7]|[0-9])|sp|ra)(?!\w)/)) {
      return "atom";
    }
    if (stream.match(/^(d[0-5]|db)(?!\w)/)) {
      return "className";
    }
    if (stream.match(/^(HASH|STR)(?=\()/)) {
      return "variableName.standard";
    }
    if (stream.match(/^"[^"]*"/)) {
      return "string";
    }
    if (stream.match(/^[()]/)) {
      return "punctuation";
    }
    if (stream.match(/^-?(\d+(\.\d+)?([eE][-+]?\d+)?)/)) {
      return "number";
    }
    if (stream.match(/^\S+/)) {
      return "propertyName";
    }
    stream.next();
    return null;
  },
});

const palette = {
  keyword: "#8fb8f0",
  type: "#76d0bc",
  property: "#d9dee6",
  number: "#f3c98b",
  string: "#bfe08a",
  comment: "#677689",
  builtin: "#b9a6f2",
  operator: "#9aa7b8",
  register: "#76d0bc",
  pin: "#f2b630",
};

export const solderHighlighter = HighlightStyle.define([
    { tag: tags.keyword, color: palette.keyword },
    { tag: tags.typeName, color: palette.type },
    { tag: tags.propertyName, color: palette.property },
    { tag: [tags.number, tags.bool], color: palette.number },
    { tag: tags.string, color: palette.string },
    { tag: tags.comment, color: palette.comment, fontStyle: "italic" },
    { tag: tags.standard(tags.variableName), color: palette.builtin },
    { tag: tags.definition(tags.variableName), color: "#ffffff", fontWeight: "600" },
    { tag: [tags.operator, tags.punctuation], color: palette.operator },
    { tag: tags.atom, color: palette.register },
    { tag: tags.className, color: palette.pin },
]);

export const highlighting = syntaxHighlighting(solderHighlighter);
