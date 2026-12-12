import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "src");

const renderSources = (folder: string, exportName: string): string => {
  const directory = join(root, folder);
  const files = readdirSync(directory)
    .filter((f) => f.endsWith(".solder"))
    .sort();
  const entries = files.map((f) => `  ${JSON.stringify(f.replace(/\.solder$/, ""))}: ${JSON.stringify(readFileSync(join(directory, f), "utf8"))},`);
  return `export const ${exportName}: Record<string, string> = {\n${entries.join("\n")}\n};\n`;
};

export const renderStdSources = (): string => renderSources("std", "stdSources");
export const renderGameSources = (): string => renderSources("game", "gameSources");

if (import.meta.main) {
  writeFileSync(join(root, "std", "sources.generated.ts"), renderStdSources());
  writeFileSync(join(root, "game", "sources.generated.ts"), renderGameSources());
}
