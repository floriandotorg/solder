#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { compile, type CompileOptions } from "./compiler";
import { game } from "./game";
import { CompileError } from "./lang/ast";

const usage = `usage: solder <file.solder> [-o out.ic10] [options]

options:
  -o <file>        write IC10 code to a file instead of stdout
  --effort <n>     number of enum encodings to try (default 120)
  --fast           skip the enum encoding search and use a narrow beam
  --O0             no optimization, readable code with labels and device names
  --O1             verified optimizations (default)
  --O2             also experimental optimizations that rely on observed game behavior
  --ir             print the optimized intermediate representation to stderr
  --stats          print line, character and search statistics to stderr`;

const args = process.argv.slice(2);
const value = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const has = (flag: string): boolean => args.includes(flag);
const positional = args.filter((a, n) => !a.startsWith("-") && args[n - 1] !== "-o" && args[n - 1] !== "--effort");
const [input] = positional;

if (!input || has("--help") || has("-h")) {
  console.error(usage);
  process.exit(input ? 0 : 2);
}

const options: CompileOptions = {
  level: has("--O0") ? 0 : has("--O2") ? 2 : 1,
  effort: Number(value("--effort") ?? 120),
  ...(has("--fast") ? { encodings: false, search: { width: 2, patience: 2 } } : {}),
};

try {
  const started = performance.now();
  const result = compile(readFileSync(input, "utf8"), options);
  const elapsed = performance.now() - started;
  const lines = result.code.split("\n");
  const problems: string[] = [];
  if (lines.length > game.limits.lines) {
    problems.push(`program has ${lines.length} lines, the IC holds ${game.limits.lines}`);
  }
  if (result.code.length > game.limits.fileSize) {
    problems.push(`program has ${result.code.length} characters, the IC holds ${game.limits.fileSize}`);
  }
  lines.forEach((line, n) => {
    if (line.length > game.limits.lineLength) {
      problems.push(`line ${n} has ${line.length} characters, the limit is ${game.limits.lineLength}`);
    }
  });
  if (has("--ir")) {
    console.error(result.ir);
  }
  const output = value("-o");
  if (output) {
    writeFileSync(output, result.code);
  } else {
    console.log(result.code);
  }
  if (has("--stats") || output) {
    const encoding = [...result.encoding].map(([name, map]) => `${name}{${[...map].map(([k, v]) => `${k}=${v}`).join(", ")}}`).join(" ");
    console.error(`${result.lines} lines, ${result.code.length} chars, ${result.explored} variants explored in ${elapsed.toFixed(0)}ms${encoding ? `, enum encoding ${encoding}` : ""}`);
  }
  for (const problem of problems) {
    console.error(`warning: ${problem}`);
  }
} catch (e) {
  if (e instanceof CompileError) {
    console.error(`${input}:${e.message}`);
    process.exit(1);
  }
  throw e;
}
