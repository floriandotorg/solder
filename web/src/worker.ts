import { compile, type CompileOptions } from "../../src/compiler";
import { CompileError } from "../../src/lang/ast";
import { errorRange } from "../../src/service/diagnostics";
import type { CompiledOutput, CompileRequest, CompileResponse } from "./protocol";

const DRAFT: CompileOptions = { encodings: false, search: { width: 2, patience: 2 } };

const send = (response: CompileResponse): void => {
  postMessage(response);
};

const run = (source: string, options: CompileOptions): CompiledOutput => {
  const started = performance.now();
  const result = compile(source, options);
  const encoding = [...result.encoding]
    .filter(([, map]) => map.size > 0)
    .map(([name, map]) => `${name} { ${[...map].map(([k, v]) => `${k} = ${v}`).join(", ")} }`)
    .join("  ");
  return { code: result.code, lines: result.lines, chars: result.code.length, ms: performance.now() - started, encoding };
};

addEventListener("message", (event: MessageEvent<CompileRequest>) => {
  const { id, source, draftOnly, level } = event.data;
  try {
    if (level === 0) {
      send({ id, phase: "final", output: run(source, { level }) });
      return;
    }
    send({ id, phase: "draft", output: run(source, { ...DRAFT, level }) });
    if (!draftOnly) {
      send({ id, phase: "final", output: run(source, { level }) });
    }
  } catch (e) {
    if (e instanceof CompileError) {
      send({ id, phase: "error", diagnostic: errorRange(source, e) });
      return;
    }
    send({ id, phase: "crash", message: e instanceof Error ? e.message : String(e) });
  }
});
