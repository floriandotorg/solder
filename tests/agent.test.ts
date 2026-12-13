import { describe, expect, test } from "bun:test";
import { AgentSession, type ChatFunction } from "../src/agent/agent";
import { createAccumulator, createSseParser, type ChatMessage, type StreamResult } from "../src/agent/openrouter";
import { LANGUAGE_REFERENCE, systemPrompt } from "../src/agent/prompt";
import { agentTools, runTool, type AgentContext, type CompileSummary } from "../src/agent/tools";
import { compile } from "../src/compiler";
import { CompileError } from "../src/lang/ast";
import { codeBlocks } from "../src/std/docs";

const editor = (initial = ""): AgentContext & { source: string; labels: string[] } => {
  const labels: string[] = [];
  const state = {
    source: initial,
    labels,
    getSource: () => state.source,
    setSource: (source: string, label: string) => {
      state.source = source;
      state.labels.push(label);
    },
    compile: async (source: string): Promise<CompileSummary> => {
      try {
        const result = compile(source, { encodings: false });
        return { ok: true, lines: result.lines, chars: result.code.length, code: result.code };
      } catch (e) {
        if (e instanceof CompileError) {
          return { ok: false, line: e.span?.line ?? 1, column: e.span?.col ?? 1, message: e.message.replace(/^\d+:\d+: /, "") };
        }
        throw e;
      }
    },
  };
  return state;
};

const PROGRAM = "device light: WallLight at d0\nfn main() {\n  light.On <- true\n  yield\n  main()\n}";

describe("agent tools", () => {
  test("every tool has a JSON schema without $schema", () => {
    expect(agentTools.map((t) => t.function.name)).toEqual(["read_source", "write_source", "edit_source", "compile_source", "search_docs", "read_doc", "find_devices", "device_info"]);
    for (const tool of agentTools) {
      expect(JSON.stringify(tool.function.parameters)).not.toContain("$schema");
    }
  });

  test("read_source numbers the lines", async () => {
    const result = await runTool("read_source", "{}", editor(PROGRAM));
    expect(result.content.split("\n")[2]).toBe("  3|   light.On <- true");
  });

  test("edit_source replaces exactly one occurrence and reports the compile result", async () => {
    const ctx = editor(PROGRAM);
    const result = await runTool("edit_source", JSON.stringify({ old_text: "light.On <- true", new_text: "light.On <- false" }), ctx);
    expect(ctx.source).toContain("light.On <- false");
    expect(result.content).toContain("Compiles to");
    expect(ctx.labels).toEqual(["agent.edit"]);
    const missing = await runTool("edit_source", JSON.stringify({ old_text: "nope", new_text: "x" }), ctx);
    expect(missing.ok).toBe(false);
    expect(missing.content).toContain("not found");
  });

  test("write_source reports compile errors with the offending line", async () => {
    const ctx = editor();
    const result = await runTool("write_source", JSON.stringify({ source: "device light: WallLight at d0\nfn main() {\n  light.Temperature <- 3\n}" }), ctx);
    expect(result.content).toContain("Compile error at line 3");
    expect(result.content).toContain("cannot write Temperature");
    expect(result.content).toContain("  3|   light.Temperature <- 3");
  });

  test("compile_source returns the IC10 code", async () => {
    const result = await runTool("compile_source", "{}", editor(PROGRAM));
    expect(result.content).toContain("s d0 On 1");
  });

  test("docs and device lookups", async () => {
    const ctx = editor();
    expect((await runTool("search_docs", JSON.stringify({ query: "celsius" }), ctx)).content).toContain("std.temperature.toCelsius");
    expect((await runTool("search_docs", JSON.stringify({ query: "GasSensor" }), ctx)).content).toContain("device.GasSensor");
    expect((await runTool("read_doc", JSON.stringify({ id: "enum.Color" }), ctx)).content).toContain("`Red = 4`");
    expect((await runTool("read_doc", JSON.stringify({ id: "device.GasSensor" }), ctx)).content).toContain("`Temperature`");
    expect((await runTool("read_doc", JSON.stringify({ id: "std.atmos" }), ctx)).content).toContain("fn isBreathable(sensor): bool");
    expect((await runTool("read_doc", JSON.stringify({ id: "array.filter" }), ctx)).content).toContain("Keeps the elements");
    expect((await runTool("find_devices", JSON.stringify({ query: "solar panel" }), ctx)).content).toContain("SolarPanel");
    const info = await runTool("device_info", JSON.stringify({ type: "WallLight" }), ctx);
    expect(info.content).toContain("Writable: Lock, On");
    expect((await runTool("device_info", JSON.stringify({ type: "Lamp" }), ctx)).ok).toBe(false);
  });

  test("bad arguments and unknown tools are reported to the model", async () => {
    const ctx = editor();
    expect((await runTool("edit_source", "{not json", ctx)).content).toContain("not valid JSON");
    expect((await runTool("write_source", "{}", ctx)).content).toContain("needs { source }");
    expect((await runTool("delete_everything", "{}", ctx)).content).toContain("Unknown tool");
  });
});

describe("system prompt", () => {
  test("lists every library module and the built-ins", () => {
    const prompt = systemPrompt();
    expect(prompt).toContain("`std.atmos`");
    expect(prompt).toContain("isBreathable");
    expect(prompt).toContain("clamp(x: num, lo: num, hi: num): num");
    expect(prompt.length).toBeLessThan(40000);
  });

  test("every example program in the language reference compiles", () => {
    const blocks = codeBlocks(LANGUAGE_REFERENCE);
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      expect(() => compile(block, { encodings: false })).not.toThrow();
    }
  });
});

describe("streaming", () => {
  test("SSE lines split across chunks are reassembled", () => {
    const events: string[] = [];
    const parse = createSseParser((data) => events.push(data));
    parse('data: {"a"');
    parse(': 1}\n: OPENROUTER PROCESSING\n\ndata: [DONE]\n');
    expect(events).toEqual(['{"a": 1}', "[DONE]"]);
  });

  test("tool call deltas are accumulated by index", () => {
    const texts: string[] = [];
    const acc = createAccumulator((t) => texts.push(t));
    acc.add({ choices: [{ delta: { content: "Let me look." } }] });
    acc.add({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "search_docs", arguments: '{"que' } }] } }] });
    acc.add({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ry":"pump"}' } }] } }] });
    acc.add({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
    expect(acc.result()).toEqual({ content: "Let me look.", finishReason: "tool_calls", toolCalls: [{ id: "c1", type: "function", function: { name: "search_docs", arguments: '{"query":"pump"}' } }] });
    expect(texts).toEqual(["Let me look."]);
  });

  test("stream errors surface as exceptions", () => {
    const acc = createAccumulator(() => {});
    expect(() => acc.add({ error: { message: "rate limited" } })).toThrow("rate limited");
  });
});

describe("agent loop", () => {
  const scripted = (replies: StreamResult[]): ChatFunction & { seen: number[] } => {
    const seen: number[] = [];
    const chat = Object.assign(
      async (options: Parameters<ChatFunction>[0]): Promise<StreamResult> => {
        seen.push(options.messages.length);
        const reply = replies.shift();
        if (!reply) {
          throw new Error("no more replies");
        }
        options.onText(reply.content);
        return reply;
      },
      { seen },
    );
    return chat;
  };

  test("runs tools until the model answers without tool calls", async () => {
    const ctx = editor();
    const chat = scripted([
      { content: "", finishReason: "tool_calls", toolCalls: [{ id: "1", type: "function", function: { name: "write_source", arguments: JSON.stringify({ source: PROGRAM }) } }] },
      { content: "Done: the light is on, 5 lines.", finishReason: "stop", toolCalls: [] },
    ]);
    const session = new AgentSession();
    const events: string[] = [];
    await session.send("Turn a light on", { apiKey: "k", model: "m", context: ctx, signal: new AbortController().signal, onEvent: (e) => events.push(e.k), chat });
    expect(ctx.source).toBe(PROGRAM);
    expect(session.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "assistant"]);
    expect(events).toEqual(["assistant", "text", "tool", "assistant", "text"]);
    const tool = session.messages[3];
    expect(tool?.role === "tool" ? tool.content : "").toContain("Compiles to");
  });

  test("a stopped run answers every pending tool call", async () => {
    const ctx = editor(PROGRAM);
    const controller = new AbortController();
    const chat = scripted([
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [
          { id: "1", type: "function", function: { name: "read_source", arguments: "{}" } },
          { id: "2", type: "function", function: { name: "compile_source", arguments: "{}" } },
        ],
      },
    ]);
    const session = new AgentSession();
    const run = session.send("Look", {
      apiKey: "k",
      model: "m",
      context: ctx,
      signal: controller.signal,
      onEvent: (e) => {
        if (e.k === "tool") {
          controller.abort();
        }
      },
      chat,
    });
    await expect(run).rejects.toThrow("Stopped");
    expect(session.messages.filter((m) => m.role === "tool").length).toBe(2);
  });
});

test("a stored conversation continues with the system prompt in front", async () => {
  const stored: ChatMessage[] = [
    { role: "user", content: "first" },
    { role: "assistant", content: "ok" },
  ];
  const session = new AgentSession(stored);
  const seen: string[] = [];
  const chat: ChatFunction = async ({ messages }) => {
    seen.push(messages.map((m) => m.role).join(","));
    return { content: "again", toolCalls: [], finishReason: "stop" };
  };
  await session.send("second", { apiKey: "k", model: "m", context: { getSource: () => "", setSource: () => {}, compile: async () => ({ ok: true, lines: 0, chars: 0, code: "" }) }, signal: new AbortController().signal, onEvent: () => {}, chat });
  expect(seen).toEqual(["system,user,assistant,user"]);
  expect(stored.map((m) => m.role)).toEqual(["system", "user", "assistant", "user", "assistant"]);
});
