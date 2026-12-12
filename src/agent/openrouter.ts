import { z } from "zod";

export const OPENROUTER_URL = "https://openrouter.ai/api/v1";

export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export type StreamResult = { content: string; toolCalls: ToolCall[]; finishReason: string | undefined };

const deltaSchema = z.object({
  error: z.object({ message: z.string() }).optional(),
  choices: z
    .array(
      z.object({
        delta: z
          .object({
            content: z.string().nullish(),
            tool_calls: z
              .array(
                z.object({
                  index: z.number(),
                  id: z.string().nullish(),
                  function: z.object({ name: z.string().nullish(), arguments: z.string().nullish() }).nullish(),
                }),
              )
              .nullish(),
          })
          .nullish(),
        finish_reason: z.string().nullish(),
      }),
    )
    .optional(),
});

export type StreamEvent = z.infer<typeof deltaSchema>;

export const createSseParser = (onEvent: (data: string) => void): ((chunk: string) => void) => {
  let buffer = "";
  return (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (line.startsWith("data:")) {
        onEvent(line.slice(5).trim());
      }
      newline = buffer.indexOf("\n");
    }
  };
};

export const createAccumulator = (onText: (text: string) => void) => {
  let content = "";
  let finishReason: string | undefined;
  const calls = new Map<number, ToolCall>();
  const add = (event: StreamEvent): void => {
    if (event.error) {
      throw new Error(event.error.message);
    }
    for (const choice of event.choices ?? []) {
      const delta = choice.delta;
      if (delta?.content) {
        content += delta.content;
        onText(delta.content);
      }
      for (const call of delta?.tool_calls ?? []) {
        const existing = calls.get(call.index) ?? { id: "", type: "function" as const, function: { name: "", arguments: "" } };
        calls.set(call.index, {
          id: existing.id || call.id || "",
          type: "function",
          function: { name: existing.function.name + (call.function?.name ?? ""), arguments: existing.function.arguments + (call.function?.arguments ?? "") },
        });
      }
      if (choice.finish_reason) {
        finishReason = choice.finish_reason;
      }
    }
  };
  const result = (): StreamResult => ({
    content,
    finishReason,
    toolCalls: [...calls.entries()].sort(([a], [b]) => a - b).map(([index, call]) => ({ ...call, id: call.id || `call_${index}` })),
  });
  return { add, result };
};

const errorSchema = z.object({ error: z.object({ message: z.string() }) });

export const streamChat = async (options: {
  apiKey: string;
  model: string;
  messages: ChatMessage[];
  tools: unknown[];
  signal: AbortSignal;
  onText: (text: string) => void;
}): Promise<StreamResult> => {
  const response = await fetch(`${OPENROUTER_URL}/chat/completions`, {
    method: "POST",
    signal: options.signal,
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      "Content-Type": "application/json",
      "X-Title": "Solder",
    },
    body: JSON.stringify({ model: options.model, messages: options.messages, tools: options.tools, stream: true }),
  });
  if (!response.ok || !response.body) {
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    const detail = errorSchema.safeParse(parsed);
    throw new Error(`OpenRouter answered ${response.status}: ${detail.success ? detail.data.error.message : text.slice(0, 200) || response.statusText}`);
  }
  const accumulator = createAccumulator(options.onText);
  const parse = createSseParser((data) => {
    if (data === "[DONE]" || data === "") {
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(data);
    } catch {
      return;
    }
    const event = deltaSchema.safeParse(json);
    if (event.success) {
      accumulator.add(event.data);
    }
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    parse(decoder.decode(value, { stream: true }));
  }
  parse("\n");
  return accumulator.result();
};

const modelsSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      name: z.string().optional(),
      created: z.number().optional(),
      supported_parameters: z.array(z.string()).optional(),
    }),
  ),
});

export type ModelInfo = { id: string; name: string; created: number };

export const fetchToolModels = async (signal?: AbortSignal): Promise<ModelInfo[]> => {
  const response = await fetch(`${OPENROUTER_URL}/models`, { signal });
  if (!response.ok) {
    throw new Error(`OpenRouter model list answered ${response.status}`);
  }
  const parsed = modelsSchema.parse(await response.json());
  return parsed.data
    .filter((m) => m.supported_parameters?.includes("tools"))
    .map((m) => ({ id: m.id, name: m.name ?? m.id, created: m.created ?? 0 }))
    .sort((a, b) => b.created - a.created);
};
