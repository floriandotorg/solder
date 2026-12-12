import { expect, test } from "bun:test";
import { chatTitle, parseChatStore, serializeChatStore, type Chat } from "../web/src/chat-store";

const chat = (id: string, tabId: string, updated: number): Chat => ({
  id,
  tabId,
  title: `chat ${id}`,
  updated,
  messages: [
    { role: "system", content: "long system prompt" },
    { role: "user", content: "make a light blink" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_source", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "fn main() {}" },
    { role: "assistant", content: "Done." },
  ],
  log: [
    { kind: "user", text: "make a light blink" },
    { kind: "tool", text: "Read the program" },
    { kind: "assistant", text: "Done." },
  ],
});

test("chats survive a round trip without the system prompt", () => {
  const store = { chats: [chat("a", "t1", 1)], current: { t1: "a" } };
  const restored = parseChatStore(serializeChatStore(store));
  expect(restored.current).toEqual({ t1: "a" });
  expect(restored.chats[0]?.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
  expect(restored.chats[0]?.log).toEqual(store.chats[0]?.log);
});

test("broken storage gives an empty store", () => {
  expect(parseChatStore(null)).toEqual({ chats: [], current: {} });
  expect(parseChatStore("{oops")).toEqual({ chats: [], current: {} });
  expect(parseChatStore(JSON.stringify({ chats: [{ id: 1 }], current: {} }))).toEqual({ chats: [], current: {} });
});

test("only the newest chats are kept, but never the open ones", () => {
  const chats = [chat("old", "t1", 1), chat("mid", "t2", 2), chat("new", "t3", 3)];
  const restored = parseChatStore(serializeChatStore({ chats, current: { t1: "old" } }, 2));
  expect(restored.chats.map((c) => c.id).sort()).toEqual(["new", "old"]);
});

test("current entries pointing at missing chats are dropped", () => {
  expect(parseChatStore(serializeChatStore({ chats: [chat("a", "t1", 1)], current: { t1: "a", t2: "gone" } })).current).toEqual({ t1: "a" });
});

test("titles come from the first line of the first message", () => {
  expect(chatTitle("Make the lights blink\nwhen it is too hot")).toBe("Make the lights blink");
  expect(chatTitle("x".repeat(100))).toBe(`${"x".repeat(59)}…`);
});
