import { streamChat, type ChatMessage, type StreamResult } from "./openrouter";
import { systemPrompt } from "./prompt";
import { agentTools, runTool, type AgentContext } from "./tools";

export const MAX_ROUNDS = 30;

export type AgentEvent = { k: "assistant" } | { k: "text"; text: string } | { k: "tool"; name: string; summary: string; ok: boolean } | { k: "limit" };

export type ChatFunction = (options: { apiKey: string; model: string; messages: ChatMessage[]; tools: unknown[]; signal: AbortSignal; onText: (text: string) => void }) => Promise<StreamResult>;

export type SendOptions = { apiKey: string; model: string; context: AgentContext; signal: AbortSignal; onEvent: (event: AgentEvent) => void; chat?: ChatFunction };

const editorNote = (source: string): string => {
  const lines = source.trim() ? source.split("\n").length : 0;
  return lines ? `\n\n(The editor currently holds a program of ${lines} lines. Call read_source to see it.)` : "\n\n(The editor is empty.)";
};

export class AgentSession {
  constructor(readonly messages: ChatMessage[] = []) {}

  reset(): void {
    this.messages.length = 0;
  }

  async send(text: string, options: SendOptions): Promise<void> {
    const chat = options.chat ?? streamChat;
    if (this.messages[0]?.role !== "system") {
      this.messages.unshift({ role: "system", content: systemPrompt() });
    }
    this.messages.push({ role: "user", content: text + editorNote(options.context.getSource()) });
    for (let round = 0; round < MAX_ROUNDS; ++round) {
      options.onEvent({ k: "assistant" });
      const result = await chat({
        apiKey: options.apiKey,
        model: options.model,
        messages: this.messages,
        tools: agentTools,
        signal: options.signal,
        onText: (delta) => options.onEvent({ k: "text", text: delta }),
      });
      this.messages.push(result.toolCalls.length ? { role: "assistant", content: result.content || null, tool_calls: result.toolCalls } : { role: "assistant", content: result.content });
      if (result.toolCalls.length === 0) {
        return;
      }
      for (const call of result.toolCalls) {
        if (options.signal.aborted) {
          this.messages.push({ role: "tool", tool_call_id: call.id, content: "Cancelled by the user." });
          continue;
        }
        const outcome = await runTool(call.function.name, call.function.arguments, options.context);
        options.onEvent({ k: "tool", name: call.function.name, summary: outcome.summary, ok: outcome.ok });
        this.messages.push({ role: "tool", tool_call_id: call.id, content: outcome.content });
      }
      if (options.signal.aborted) {
        throw new DOMException("Stopped", "AbortError");
      }
    }
    options.onEvent({ k: "limit" });
  }
}
