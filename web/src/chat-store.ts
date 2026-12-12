import { z } from "zod";
import type { ChatMessage } from "../../src/agent/openrouter";

export type LogKind = "user" | "assistant" | "tool" | "tool-failed" | "error";
export type LogEntry = { kind: LogKind; text: string };
export type Chat = { id: string; tabId: string; title: string; updated: number; messages: ChatMessage[]; log: LogEntry[] };
export type ChatStore = { chats: Chat[]; current: Record<string, string> };

export const MAX_CHATS = 50;
const TITLE_LENGTH = 60;

const toolCallSchema = z.object({ id: z.string(), type: z.literal("function"), function: z.object({ name: z.string(), arguments: z.string() }) });

const messageSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("system"), content: z.string() }),
  z.object({ role: z.literal("user"), content: z.string() }),
  z.object({ role: z.literal("assistant"), content: z.string().nullable(), tool_calls: z.array(toolCallSchema).optional() }),
  z.object({ role: z.literal("tool"), tool_call_id: z.string(), content: z.string() }),
]);

const storeSchema = z.object({
  chats: z.array(
    z.object({
      id: z.string(),
      tabId: z.string(),
      title: z.string(),
      updated: z.number(),
      messages: z.array(messageSchema),
      log: z.array(z.object({ kind: z.enum(["user", "assistant", "tool", "tool-failed", "error"]), text: z.string() })),
    }),
  ),
  current: z.record(z.string(), z.string()),
});

const withValidCurrent = (store: ChatStore): ChatStore => {
  const ids = new Set(store.chats.map((c) => c.id));
  return { chats: store.chats, current: Object.fromEntries(Object.entries(store.current).filter(([, id]) => ids.has(id))) };
};

export const parseChatStore = (raw: string | null): ChatStore => {
  if (raw === null) {
    return { chats: [], current: {} };
  }
  try {
    const parsed = storeSchema.safeParse(JSON.parse(raw));
    return parsed.success ? withValidCurrent(parsed.data) : { chats: [], current: {} };
  } catch {
    return { chats: [], current: {} };
  }
};

export const serializeChatStore = (store: ChatStore, limit = MAX_CHATS): string => {
  const open = new Set(Object.values(store.current));
  const kept = [...store.chats]
    .sort((a, b) => Number(open.has(b.id)) - Number(open.has(a.id)) || b.updated - a.updated)
    .slice(0, Math.max(limit, open.size))
    .map((c) => ({ ...c, messages: c.messages.filter((m) => m.role !== "system") }));
  return JSON.stringify(withValidCurrent({ chats: kept, current: store.current }));
};

export const chatTitle = (text: string): string => {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH - 1)}…` : line;
};
