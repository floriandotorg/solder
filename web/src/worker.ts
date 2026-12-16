import { compile } from "../../src/compiler";
import { CompileError } from "../../src/lang/ast";
import { errorRange } from "../../src/service/diagnostics";
import type { CompileRequest, CompileResponse } from "./protocol";

const run = ({ source, level }: CompileRequest): CompileResponse => {
  try {
    const started = performance.now();
    const { code, lines, encoding } = compile(source, { level });
    const description = [...encoding]
      .filter(([, map]) => map.size > 0)
      .map(([name, map]) => `${name} { ${[...map].map(([k, v]) => `${k} = ${v}`).join(", ")} }`)
      .join("  ");
    return { kind: "success", output: { code, lines, chars: code.length, ms: performance.now() - started, encoding: description } };
  } catch (e) {
    if (e instanceof CompileError) {
      return { kind: "error", diagnostic: errorRange(source, e) };
    }
    return { kind: "crash", message: e instanceof Error ? e.message : String(e) };
  }
};

addEventListener("message", (event: MessageEvent<CompileRequest>) => {
  postMessage(run(event.data));
});
