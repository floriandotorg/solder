import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const directory = join(import.meta.dir, "..", "src", "std");

export const renderStdSources = (): string => {
  const files = readdirSync(directory)
    .filter((f) => f.endsWith(".solder"))
    .sort();
  const entries = files.map((f) => `  ${JSON.stringify(f.replace(/\.solder$/, ""))}: ${JSON.stringify(readFileSync(join(directory, f), "utf8"))},`);
  return `export const stdSources: Record<string, string> = {\n${entries.join("\n")}\n};\n`;
};

if (import.meta.main) {
  writeFileSync(join(directory, "sources.generated.ts"), renderStdSources());
}
