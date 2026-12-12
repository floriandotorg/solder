import { describe, expect, test } from "bun:test";
import { insertNewlineAndIndent } from "@codemirror/commands";
import { getIndentation, indentUnit } from "@codemirror/language";
import { EditorState, type Transaction } from "@codemirror/state";
import { solder } from "../web/src/languages";

const stateOf = (doc: string, cursor = doc.length): EditorState => EditorState.create({ doc, selection: { anchor: cursor }, extensions: [solder, indentUnit.of("  ")] });

const indentOfLine = (doc: string, line: number): number | null => {
  const state = stateOf(doc);
  return getIndentation(state, state.doc.line(line).from);
};

const pressEnter = (doc: string): string => {
  const cursor = doc.indexOf("|");
  let state = stateOf(doc.replace("|", ""), cursor);
  insertNewlineAndIndent({
    state,
    dispatch: (tr: Transaction) => {
      state = tr.state;
    },
  });
  const head = state.selection.main.head;
  return `${state.doc.sliceString(0, head)}|${state.doc.sliceString(head)}`;
};

describe("auto indent", () => {
  test("indents inside braces and dedents closing braces", () => {
    const doc = "fn main() {\nlet x = 1\nif x > 0 {\nyield\n}\n}";
    expect(indentOfLine(doc, 2)).toBe(2);
    expect(indentOfLine(doc, 4)).toBe(4);
    expect(indentOfLine(doc, 5)).toBe(2);
    expect(indentOfLine(doc, 6)).toBe(0);
  });

  test("Enter after an opening brace indents the new line", () => {
    expect(pressEnter("fn main() {|")).toBe("fn main() {\n  |");
    expect(pressEnter("fn main() {|}")).toBe("fn main() {\n  |\n}");
    expect(pressEnter("fn main() {\n  if ready {|")).toBe("fn main() {\n  if ready {\n    |");
  });

  test("Enter keeps the level of the current block", () => {
    expect(pressEnter("fn main() {\n  let x = 1|")).toBe("fn main() {\n  let x = 1\n  |");
  });

  test("continuation lines after = => <- and operators are indented once", () => {
    expect(pressEnter("fn f(x: num): num =|")).toBe("fn f(x: num): num =\n  |");
    expect(pressEnter("fn main() {\n  heater.On <-|")).toBe("fn main() {\n  heater.On <-\n    |");
    expect(pressEnter("fn main() {\n  let total = a +|")).toBe("fn main() {\n  let total = a +\n    |");
    expect(pressEnter("fn f(m: Mode) = match m {\n  Idle =>|")).toBe("fn f(m: Mode) = match m {\n  Idle =>\n    |");
    expect(pressEnter("fn f(x: num): num =\n  x * 2|")).toBe("fn f(x: num): num =\n  x * 2\n|");
  });

  test("brackets of arrays, calls and struct declarations", () => {
    expect(pressEnter("const XS = [|")).toBe("const XS = [\n  |");
    expect(pressEnter("struct Point {|")).toBe("struct Point {\n  |");
    expect(indentOfLine("fn main() {\n  f(\n    1,\n  )\n}", 4)).toBe(2);
  });

  test("comments and strings do not change the level", () => {
    expect(pressEnter("fn main() { // {|")).toBe("fn main() { // {\n  |");
    expect(pressEnter('fn main() {\n  let h = hash("{")|')).toBe('fn main() {\n  let h = hash("{")\n  |');
  });
});
