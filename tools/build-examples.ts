import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { compile } from "../src/compiler";

for (const dir of ["examples", "bench/programs"]) {
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".solder")).sort()) {
    const path = `${dir}/${file}`;
    const { code, lines } = compile(readFileSync(path, "utf8"));
    const out = path.replace(/\.solder$/, ".ic10");
    writeFileSync(out, code);
    console.log(`${String(lines).padStart(4)} ${out}`);
  }
}
