import { z } from "zod";
import { deviceTypes, game } from "../game";
import { docEntry, searchDocs } from "../service/docindex";
import { stdCatalog } from "../std/docs";

export type CompileSummary = { ok: true; lines: number; chars: number; code: string } | { ok: false; line: number; column: number; message: string };

export type AgentContext = {
  getSource: () => string;
  setSource: (source: string, label: string) => void;
  compile: (source: string) => Promise<CompileSummary>;
};

export type ToolResult = { content: string; summary: string; ok: boolean };

export type ToolDefinition = { type: "function"; function: { name: string; description: string; parameters: unknown } };

const schemas = {
  read_source: z.object({}),
  write_source: z.object({ source: z.string().describe("The complete new program") }),
  edit_source: z.object({
    old_text: z.string().describe("Exact text to replace, copied from read_source without the line number prefixes. Must occur exactly once; include enough surrounding lines to be unique."),
    new_text: z.string().describe("Replacement text"),
  }),
  compile_source: z.object({}),
  search_docs: z.object({ query: z.string().describe("Words to search for, e.g. 'pressure kpa', 'celsius', 'Color', 'GasSensor' or an IC10 instruction like 'slt'") }),
  read_doc: z.object({ id: z.string().describe("A documentation id from search_docs, e.g. 'std.atmos', 'std.atmos.isBreathable', 'builtin.clamp', 'array.filter', 'guide.arrays', 'enum.Color', 'enum.LogicType', 'device.GasSensor' or 'ic10.slt'") }),
  find_devices: z.object({ query: z.string().describe("Words describing the device, e.g. 'solar panel', 'gas sensor', 'pump'") }),
  device_info: z.object({ type: z.string().describe("A device type name as used in Solder, e.g. 'GasSensor' or 'SolarPanel'") }),
} as const;

type ToolName = keyof typeof schemas;

const descriptions: Record<ToolName, string> = {
  read_source: "Read the program currently in the editor, with line numbers.",
  write_source: "Replace the whole program in the editor. Use for new programs or large rewrites. Returns the compile result.",
  edit_source: "Replace one exact piece of the program in the editor. Prefer this for small changes. Returns the compile result.",
  compile_source: "Compile the program in the editor and return the IC10 output, its line count, or the first error.",
  search_docs: "Search the documentation of the standard library, built-in functions, array methods, the language reference, the game's enums (enum.Color, enum.LogicType), device types (device.GasSensor) and IC10 instructions (ic10.slt). Returns ids, signatures and one-line summaries.",
  read_doc: "Read one documentation article in full: a module overview with all its members, a function with examples, a chapter of the language reference, a game enum with all values, a device type with the properties it can read and write, or an IC10 instruction with its operand pattern.",
  find_devices: "Find game device types by name or description. Returns type names to use in device declarations.",
  device_info: "Show which logic properties a device type can read and write, and its description. Check this before using a property.",
};

const isToolName = (name: string): name is ToolName => Object.hasOwn(schemas, name);

export const agentTools: ToolDefinition[] = Object.keys(schemas)
  .filter(isToolName)
  .map((name) => {
    const { $schema: _, ...parameters } = z.toJSONSchema(schemas[name]);
    return { type: "function", function: { name, description: descriptions[name], parameters } };
  });

const numbered = (source: string): string =>
  source
    .split("\n")
    .map((line, n) => `${String(n + 1).padStart(3)}| ${line}`)
    .join("\n");

const describeCompile = (summary: CompileSummary, source: string, withCode: boolean): string => {
  if (!summary.ok) {
    const line = source.split("\n")[summary.line - 1] ?? "";
    return `Compile error at line ${summary.line}, column ${summary.column}: ${summary.message}\n${String(summary.line).padStart(3)}| ${line}`;
  }
  const limits = [summary.lines > game.limits.lines ? `Too long for one IC: ${summary.lines} of ${game.limits.lines} lines.` : "", summary.chars > game.limits.fileSize ? `Too large: ${summary.chars} of ${game.limits.fileSize} characters.` : ""].filter(Boolean);
  const head = `Compiles to ${summary.lines} IC10 lines (${summary.chars} characters).${limits.length ? ` ${limits.join(" ")}` : ""}`;
  return withCode ? `${head}\n\n${summary.code}` : head;
};

const compileLabel = (summary: CompileSummary): string => (summary.ok ? `compiles to ${summary.lines} ${summary.lines === 1 ? "line" : "lines"}` : `error in line ${summary.line}`);

const firstSentence = (text: string): string => /^(.*?[.!?])(\s|$)/.exec(text.replace(/\s+/g, " ").trim())?.[1] ?? text.slice(0, 140);

const findDevices = (query: string): string => {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const scored = [...deviceTypes]
    .filter(([key]) => !key.startsWith("Structure") || !deviceTypes.has(key.replace(/^Structure/, "")))
    .map(([key, info]) => {
      const haystack = `${key} ${info.name}`.toLowerCase();
      const described = info.description.toLowerCase();
      const score = terms.reduce((acc, t) => acc + (key.toLowerCase() === t ? 10 : haystack.includes(t) ? 3 : described.includes(t) ? 1 : 0), 0);
      return { key, info, score, all: terms.every((t) => haystack.includes(t) || described.includes(t)) };
    })
    .filter((d) => d.score > 0)
    .sort((a, b) => Number(b.all) - Number(a.all) || b.score - a.score || a.key.length - b.key.length)
    .slice(0, 20);
  if (scored.length === 0) {
    return `No device type matches "${query}". Try another word.`;
  }
  return scored.map((d) => `${d.key} (${d.info.name}): ${firstSentence(d.info.description) || "no description"}`).join("\n");
};

const deviceInfo = (type: string): string | undefined => {
  const info = deviceTypes.get(type);
  if (!info) {
    return undefined;
  }
  return [
    `${type} (${info.name}), prefab ${info.prefab}, hash ${info.hash}, ${info.slots} slots`,
    info.description ? `Description: ${info.description}` : "",
    `Readable: ${info.read.join(", ") || "nothing"}`,
    `Writable: ${info.write.join(", ") || "nothing"}`,
  ]
    .filter(Boolean)
    .join("\n");
};

const readDoc = (id: string): string | undefined => {
  const entry = docEntry(id);
  if (!entry) {
    return undefined;
  }
  const parts = [`# ${entry.title}`, entry.signature ? `\`${entry.signature}\`` : "", entry.markdown];
  if (entry.section === "module" && entry.module) {
    const module = stdCatalog().find((m) => m.name === entry.module);
    parts.push(`## Members (read std.${entry.module}.<name> for details)\n${(module?.members ?? []).map((m) => `- ${m.signature}: ${m.summary}`).join("\n")}`);
  }
  return parts.filter(Boolean).join("\n\n");
};

export const runTool = async (name: string, rawArgs: string, ctx: AgentContext): Promise<ToolResult> => {
  if (!isToolName(name)) {
    return { ok: false, content: `Unknown tool ${name}. Available: ${Object.keys(schemas).join(", ")}`, summary: `Unknown tool ${name}` };
  }
  let parsedJson: unknown;
  try {
    parsedJson = rawArgs.trim() ? JSON.parse(rawArgs) : {};
  } catch {
    return { ok: false, content: `The arguments are not valid JSON: ${rawArgs.slice(0, 200)}`, summary: `${name}: invalid arguments` };
  }
  switch (name) {
    case "read_source": {
      const source = ctx.getSource();
      return { ok: true, content: source.trim() ? numbered(source) : "(the editor is empty)", summary: "Read the program" };
    }
    case "write_source": {
      const args = schemas.write_source.safeParse(parsedJson);
      if (!args.success) {
        return { ok: false, content: "write_source needs { source }", summary: "write_source: invalid arguments" };
      }
      ctx.setSource(args.data.source, "agent.write");
      const summary = await ctx.compile(args.data.source);
      return { ok: true, content: `Program replaced. ${describeCompile(summary, args.data.source, false)}`, summary: `Rewrote the program, ${compileLabel(summary)}` };
    }
    case "edit_source": {
      const args = schemas.edit_source.safeParse(parsedJson);
      if (!args.success) {
        return { ok: false, content: "edit_source needs { old_text, new_text }", summary: "edit_source: invalid arguments" };
      }
      const source = ctx.getSource();
      const { old_text: oldText, new_text: newText } = args.data;
      const count = oldText ? source.split(oldText).length - 1 : 0;
      if (count !== 1) {
        return {
          ok: false,
          content: count === 0 ? "old_text was not found. Call read_source and copy the text exactly (without line number prefixes)." : `old_text occurs ${count} times. Include more surrounding lines so it is unique.`,
          summary: "Edit failed, text not found exactly once",
        };
      }
      const next = source.replace(oldText, () => newText);
      ctx.setSource(next, "agent.edit");
      const summary = await ctx.compile(next);
      const line = source.slice(0, source.indexOf(oldText)).split("\n").length;
      return { ok: true, content: `Edited at line ${line}. ${describeCompile(summary, next, false)}`, summary: `Edited line ${line}, ${compileLabel(summary)}` };
    }
    case "compile_source": {
      const source = ctx.getSource();
      const summary = await ctx.compile(source);
      return { ok: summary.ok, content: describeCompile(summary, source, true), summary: `Compiled, ${compileLabel(summary)}` };
    }
    case "search_docs": {
      const args = schemas.search_docs.safeParse(parsedJson);
      if (!args.success) {
        return { ok: false, content: "search_docs needs { query }", summary: "search_docs: invalid arguments" };
      }
      const results = searchDocs(args.data.query, 15);
      const content = results.length ? results.map((e) => `${e.id}${e.signature ? ` | ${e.signature}` : ""} | ${e.summary}`).join("\n") : `Nothing matches "${args.data.query}". Try fewer or other words.`;
      return { ok: true, content, summary: `Searched the docs for "${args.data.query}"` };
    }
    case "read_doc": {
      const args = schemas.read_doc.safeParse(parsedJson);
      if (!args.success) {
        return { ok: false, content: "read_doc needs { id }", summary: "read_doc: invalid arguments" };
      }
      const doc = readDoc(args.data.id);
      return doc ? { ok: true, content: doc, summary: `Read ${args.data.id}` } : { ok: false, content: `No article with id ${args.data.id}. Use search_docs to find ids.`, summary: `No article ${args.data.id}` };
    }
    case "find_devices": {
      const args = schemas.find_devices.safeParse(parsedJson);
      if (!args.success) {
        return { ok: false, content: "find_devices needs { query }", summary: "find_devices: invalid arguments" };
      }
      return { ok: true, content: findDevices(args.data.query), summary: `Looked up devices for "${args.data.query}"` };
    }
    case "device_info": {
      const args = schemas.device_info.safeParse(parsedJson);
      if (!args.success) {
        return { ok: false, content: "device_info needs { type }", summary: "device_info: invalid arguments" };
      }
      const info = deviceInfo(args.data.type);
      return info ? { ok: true, content: info, summary: `Checked ${args.data.type}` } : { ok: false, content: `Unknown device type ${args.data.type}. ${findDevices(args.data.type)}`, summary: `Unknown device ${args.data.type}` };
    }
  }
};
