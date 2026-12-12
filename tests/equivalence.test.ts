import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { compile } from "../src/compiler";
import { differentialTest } from "../src/interp/harness";

const dirs = ["examples", "bench/programs"];
const files = dirs.flatMap((dir) => {
  try {
    return readdirSync(dir).filter((f) => f.endsWith(".solder")).map((f) => `${dir}/${f}`);
  } catch {
    return [];
  }
});

for (const file of files) {
  test(`compiled ${file} matches the reference interpreter`, () => {
    const source = readFileSync(file, "utf8");
    const { code } = compile(source);
    for (let seed = 1; seed <= 6; ++seed) {
      const divergence = differentialTest(source, code, 400, seed * 7919);
      expect(divergence).toBeUndefined();
    }
  }, 120000);
}
