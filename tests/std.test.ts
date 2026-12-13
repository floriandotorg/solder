import { describe, expect, test } from "bun:test";
import { compile } from "../src/compiler";
import { lookupPrefabHash } from "../src/game";
import { stdModules } from "../src/std";
import { codeBlocks, stdCatalog } from "../src/std/docs";
import { arrayFunctionDocs, arrayMethodDocs, builtinDocs } from "../src/service/builtins";
import { deviceDocs, enumDocs } from "../src/service/gamedocs";
import { guides } from "../src/service/guides";
import { renderStdSources } from "../tools/build-std";
import { readFileSync } from "node:fs";

const importAll = Object.keys(stdModules)
  .map((m) => `import std.${m}`)
  .join("\n");

const holds = (expression: string, expected: string, prelude = ""): boolean => {
  const numeric = /^-?\d/.test(expected);
  const check = numeric ? `approx(${expression}, ${expected}, 0.000001)` : expected === "true" ? expression : expected === "false" ? `not (${expression})` : `(${expression}) == (${expected})`;
  const result = compile(`${importAll}\n${prelude}\nconst R = ${check}\nfn main() { self.Setting <- R }`, { encodings: false });
  return result.code === "s db Setting 1";
};

test("generated std sources are up to date (run bun run std)", () => {
  expect(readFileSync(new URL("../src/std/sources.generated.ts", import.meta.url), "utf8")).toBe(renderStdSources());
});

test("every std module compiles on its own", () => {
  for (const name of Object.keys(stdModules)) {
    expect(() => compile(`import std.${name}\nfn main() { yield }`, { encodings: false })).not.toThrow();
  }
});

test("every prefab name hashed in std exists in the game", () => {
  for (const [name, source] of Object.entries(stdModules)) {
    for (const m of source.matchAll(/hash\("([^"]+)"\)/g)) {
      expect({ module: name, prefab: m[1], known: lookupPrefabHash(m[1] ?? "") !== undefined }).toEqual({ module: name, prefab: m[1], known: true });
    }
  }
});

for (const module of stdCatalog()) {
  describe(`std.${module.name}`, () => {
    test("module documentation has a summary and an example", () => {
      expect(module.summary.length).toBeGreaterThan(10);
      expect(codeBlocks(module.doc).length).toBeGreaterThan(0);
      for (const block of codeBlocks(module.doc)) {
        expect(() => compile(block, { encodings: false })).not.toThrow();
      }
    });

    for (const member of module.members) {
      test(`${member.name}: documented examples hold`, () => {
        const blocks = codeBlocks(member.doc);
        expect(blocks.length).toBeGreaterThan(0);
        let checks = 0;
        for (const block of blocks) {
          if (/\bfn main\b/.test(block)) {
            expect(() => compile(block, { encodings: false })).not.toThrow();
            ++checks;
            continue;
          }
          for (const line of block.split("\n")) {
            const m = /^(.*?)\s*\/\/ => (.+)$/.exec(line.trim());
            if (m?.[1] && m[2]) {
              expect({ example: line.trim(), holds: holds(m[1], m[2]) }).toEqual({ example: line.trim(), holds: true });
              ++checks;
            }
          }
        }
        expect(checks).toBeGreaterThan(0);
      });
    }
  });
}

describe("built-in function and array method docs", () => {
  for (const builtin of [...builtinDocs, ...arrayFunctionDocs, ...arrayMethodDocs]) {
    test(`${builtin.name}: documented examples hold`, () => {
      let checks = 0;
      for (const block of codeBlocks(builtin.doc)) {
        if (/\bfn main\b/.test(block)) {
          expect(() => compile(block, { encodings: false })).not.toThrow();
          ++checks;
          continue;
        }
        for (const line of block.split("\n")) {
          const m = /^(.*?)\s*\/\/ => (.+)$/.exec(line.trim());
          if (m?.[1] && m[2]) {
            expect({ example: line.trim(), holds: holds(m[1], m[2]) }).toEqual({ example: line.trim(), holds: true });
            ++checks;
          }
        }
      }
      expect(checks).toBeGreaterThan(0);
    });
  }
});

describe("game enum and device type docs", () => {
  test("every documented enum example program compiles", () => {
    for (const e of enumDocs) {
      const blocks = codeBlocks(e.markdown);
      if (e.id) {
        expect(blocks).toEqual([]);
        continue;
      }
      expect(blocks.length).toBeGreaterThan(0);
      for (const block of blocks) {
        expect(() => compile(block, { encodings: false })).not.toThrow();
      }
    }
  });

  test("every documented device example program compiles", () => {
    for (const d of deviceDocs) {
      const blocks = codeBlocks(d.markdown);
      expect(blocks.length).toBe(1);
      for (const block of blocks) {
        expect(() => compile(block, { encodings: false })).not.toThrow();
      }
    }
  });
});

describe("guides", () => {
  for (const guide of guides) {
    test(`${guide.title}: examples hold`, () => {
      const blocks = codeBlocks(guide.markdown);
      const prelude = blocks.filter((b) => !/\bfn main\b/.test(b) && !b.includes("// =>")).join("\n");
      let checks = 0;
      for (const block of blocks) {
        if (/\bfn main\b/.test(block)) {
          expect(() => compile(block, { encodings: false })).not.toThrow();
          ++checks;
          continue;
        }
        for (const line of block.split("\n")) {
          const m = /^(.*?)\s*\/\/ => (.+)$/.exec(line.trim());
          if (m?.[1] && m[2]) {
            expect({ example: line.trim(), holds: holds(m[1], m[2], prelude) }).toEqual({ example: line.trim(), holds: true });
            ++checks;
          }
        }
      }
      expect(checks).toBeGreaterThan(0);
    });
  }
});
