import { CompileError, type Span } from "../lang/ast";
import { parse } from "../lang/parser";
import { lowerProgram } from "../lower/lower";

export type Diagnostic = { from: number; to: number; message: string };

const offsetOf = (source: string, span: Span): number => {
  let offset = 0;
  for (let n = 1; n < span.line; ++n) {
    const next = source.indexOf("\n", offset);
    if (next < 0) {
      return source.length;
    }
    offset = next + 1;
  }
  return Math.min(offset + span.col - 1, source.length);
};

export const errorRange = (source: string, error: CompileError): Diagnostic => {
  const message = error.span ? error.message.replace(/^\d+:\d+: /, "") : error.message;
  if (!error.span) {
    return { from: 0, to: 0, message };
  }
  let from = offsetOf(source, error.span);
  if (source[from] === ".") {
    ++from;
  }
  const word = /^(\w+|"[^"\n]*"?|\S)/.exec(source.slice(from))?.[0] ?? "";
  return { from, to: from + word.length, message };
};

export const diagnose = (source: string): Diagnostic[] => {
  try {
    lowerProgram(parse(source));
    return [];
  } catch (e) {
    if (e instanceof CompileError) {
      return [errorRange(source, e)];
    }
    throw e;
  }
};
