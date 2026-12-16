import { expect, test } from "bun:test";
import { compile } from "../src/compiler";
import type { CompileResponse } from "../web/src/protocol";

test("the worker returns one optimized result or diagnostic per request", async () => {
  const source = await Bun.file(new URL("../examples/thermostat.solder", import.meta.url)).text();
  const worker = new Worker(new URL("../web/src/worker.ts", import.meta.url));
  try {
    const responses: CompileResponse[] = [];
    await new Promise<void>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<CompileResponse>) => {
        responses.push(event.data);
        if (responses.length === 2) {
          resolve();
        }
      };
      worker.onerror = reject;
      worker.postMessage({ source, level: 1 });
      worker.postMessage({ source: "fn main( {", level: 1 });
    });
    expect(responses[0]).toMatchObject({ kind: "success", output: { code: compile(source, { level: 1 }).code } });
    expect(responses[1]?.kind).toBe("error");
  } finally {
    worker.terminate();
  }
}, 30000);
