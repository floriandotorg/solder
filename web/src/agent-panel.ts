import { AgentSession } from "../../src/agent/agent";
import { fetchToolModels, type ModelInfo } from "../../src/agent/openrouter";
import type { AgentContext } from "../../src/agent/tools";
import { chatTitle, MAX_CHATS, parseChatStore, serializeChatStore, type Chat, type LogEntry } from "./chat-store";
import { renderAgentMarkdown } from "./agent-markdown";
import { escapeHtml } from "./markdown";

const KEY_STORAGE = "solder.openrouter.key";
const MODEL_STORAGE = "solder.openrouter.model";
const CHAT_STORAGE = "solder.chats";

const LOG_CLASS: Record<LogEntry["kind"], string> = {
  user: "agent-user",
  assistant: "agent-assistant doc-body",
  tool: "agent-tool",
  "tool-failed": "agent-tool agent-tool-failed",
  error: "agent-error",
};

const pickDefaultModel = (models: ModelInfo[]): string => {
  const preferred = models.find((m) => /^anthropic\/claude-.*sonnet/.test(m.id)) ?? models.find((m) => m.id.startsWith("anthropic/")) ?? models[0];
  return preferred?.id ?? "";
};

const query = <T extends Element>(root: ParentNode, selector: string, type: { new (): T }): T => {
  const found = root.querySelector(selector);
  if (!(found instanceof type)) {
    throw new Error(`${selector} missing`);
  }
  return found;
};

const newId = (): string => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

const entryHtml = (entry: LogEntry): string => (entry.kind === "assistant" ? renderAgentMarkdown(entry.text) : entry.kind === "user" ? escapeHtml(entry.text).replace(/\n/g, "<br>") : escapeHtml(entry.text));

const when = (time: number): string => {
  const date = new Date(time);
  const today = new Date().toDateString() === date.toDateString();
  return today ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : date.toLocaleDateString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
};

type PanelOptions = {
  contextFor: (tabId: string) => AgentContext;
  tabName: (tabId: string) => string | undefined;
  onOpen: () => void;
};

export const createAgentPanel = (panel: HTMLElement, toggle: HTMLButtonElement, { contextFor, tabName, onOpen }: PanelOptions): { open: () => void; close: () => void; showTab: (tabId: string) => void } => {
  panel.innerHTML = `<div class="docs-head agent-head">
  <h2 class="agent-title">Agent</h2>
  <button type="button" class="docs-back agent-history-toggle" aria-expanded="false">History</button>
  <button type="button" class="docs-back agent-new">New chat</button>
  <button type="button" class="docs-back agent-settings-toggle" aria-expanded="false">Settings</button>
  <button type="button" class="docs-close">Close</button>
</div>
<form class="agent-settings" hidden>
  <label>OpenRouter API key
    <span class="agent-key-row"><input type="password" class="agent-key" autocomplete="off" spellcheck="false" placeholder="sk-or-..." /><button type="button" class="docs-back agent-key-show">Show</button></span>
  </label>
  <label>Model
    <input type="text" class="agent-model" list="agent-models" spellcheck="false" placeholder="Loading models" />
    <datalist id="agent-models"></datalist>
  </label>
  <p class="agent-note">The key is stored in this browser's local storage and sent only to openrouter.ai. Get one at <a href="https://openrouter.ai/keys" target="_blank" rel="noopener">openrouter.ai/keys</a>. The list shows models that can use tools.</p>
  <div class="agent-settings-actions"><button type="submit" class="copy">Save</button><button type="button" class="docs-back agent-forget">Forget key</button></div>
</form>
<div class="agent-history-panel" hidden></div>
<div class="agent-log" aria-live="polite"></div>
<form class="agent-input">
  <div class="agent-composer">
    <textarea rows="2" placeholder="Describe what the program should do, or what to change" aria-label="Message to the agent"></textarea>
    <div class="agent-composer-bar">
      <span class="agent-hint">Enter sends, Shift+Enter adds a line</span>
      <button type="submit" class="agent-send">Send</button>
    </div>
  </div>
</form>`;
  const settings = query(panel, ".agent-settings", HTMLFormElement);
  const historyPanel = query(panel, ".agent-history-panel", HTMLDivElement);
  const settingsToggle = query(panel, ".agent-settings-toggle", HTMLButtonElement);
  const keyInput = query(panel, ".agent-key", HTMLInputElement);
  const keyShow = query(panel, ".agent-key-show", HTMLButtonElement);
  const modelInput = query(panel, ".agent-model", HTMLInputElement);
  const modelList = query(panel, "#agent-models", HTMLDataListElement);
  const forget = query(panel, ".agent-forget", HTMLButtonElement);
  const log = query(panel, ".agent-log", HTMLDivElement);
  const inputForm = query(panel, ".agent-input", HTMLFormElement);
  const input = query(panel, ".agent-input textarea", HTMLTextAreaElement);
  const send = query(panel, ".agent-send", HTMLButtonElement);
  const hint = query(panel, ".agent-hint", HTMLSpanElement);
  const newChat = query(panel, ".agent-new", HTMLButtonElement);
  const closeButton = query(panel, ".docs-close", HTMLButtonElement);
  const historyToggle = query(panel, ".agent-history-toggle", HTMLButtonElement);

  const store = parseChatStore(localStorage.getItem(CHAT_STORAGE));
  const sessions = new Map<string, AgentSession>();
  const running = new Map<string, AbortController>();
  let shownTab = "";
  let showingHistory = false;
  let rendered: { chatId: string | undefined; nodes: HTMLElement[] } = { chatId: undefined, nodes: [] };
  let modelsLoaded = false;

  const shownChat = (): Chat | undefined => store.chats.find((c) => c.id === store.current[shownTab]);
  const sessionFor = (chat: Chat): AgentSession => {
    const existing = sessions.get(chat.id);
    if (existing) {
      return existing;
    }
    const session = new AgentSession(chat.messages);
    sessions.set(chat.id, session);
    return session;
  };

  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  const save = (): void => {
    clearTimeout(saveTimer);
    for (let limit = MAX_CHATS; limit >= 0; limit -= 5) {
      try {
        localStorage.setItem(CHAT_STORAGE, serializeChatStore(store, limit));
        return;
      } catch {
        continue;
      }
    }
  };
  const scheduleSave = (): void => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 500);
  };

  const showSettings = (visible: boolean): void => {
    settings.hidden = !visible;
    settingsToggle.setAttribute("aria-expanded", String(visible));
  };

  const emptyHtml = (): string => {
    const hasKey = Boolean(localStorage.getItem(KEY_STORAGE));
    return hasKey
      ? `<p class="agent-empty">Tell the agent what to build or change, for example: <em>"Turn on the wall heater on d1 when the gas sensor on d0 reads below 20 °C, and show the temperature on a console."</em> It edits the program in the editor; Ctrl+Z undoes its changes.</p>`
      : `<p class="agent-empty">Add an OpenRouter API key and pick a model to start. The agent writes and changes Solder programs in the editor and looks up the library and the game's devices as it works.</p>`;
  };

  let loading: Promise<void> | undefined;
  const loadModels = (): Promise<void> => {
    loading ??= fetchModels();
    return loading;
  };
  const fetchModels = async (): Promise<void> => {
    if (modelsLoaded) {
      return;
    }
    try {
      const models = await fetchToolModels();
      modelsLoaded = true;
      modelList.innerHTML = models.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)}</option>`).join("");
      modelInput.placeholder = "Search a model";
      if (!modelInput.value) {
        modelInput.value = localStorage.getItem(MODEL_STORAGE) ?? pickDefaultModel(models);
      }
    } catch {
      loading = undefined;
      modelInput.placeholder = "Type a model id, e.g. anthropic/claude-sonnet-...";
    }
  };

  const working = document.createElement("div");
  working.className = "agent-working";
  working.setAttribute("role", "status");
  working.innerHTML = `<span class="agent-spinner" aria-hidden="true"></span><span>Working</span>`;

  const fitInput = (): void => {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
  };

  const updateComposer = (): void => {
    const chat = shownChat();
    const active = chat !== undefined && running.has(chat.id);
    send.textContent = active ? "Stop" : "Send";
    send.classList.toggle("agent-stop", active);
    send.setAttribute("aria-label", active ? "Stop the agent" : "Send message");
    hint.textContent = active ? "The agent is working on the program" : "Enter sends, Shift+Enter adds a line";
    input.disabled = active;
    newChat.disabled = active;
  };

  const historyHtml = (): string => {
    const chats = [...store.chats].sort((a, b) => b.updated - a.updated);
    if (chats.length === 0) {
      return `<p class="agent-empty">No chats yet. Every chat is kept here, with the tab it belongs to.</p>`;
    }
    const open = store.current[shownTab];
    return `<ul class="agent-history">${chats
      .map((c) => {
        const tab = tabName(c.tabId);
        const busy = running.has(c.id);
        const meta = [tab ? `tab ${tab}` : "closed tab", when(c.updated), busy ? "working" : ""].filter(Boolean).join(" · ");
        return `<li class="${c.id === open ? "current" : ""}"><button type="button" class="agent-history-item" data-chat="${c.id}"${busy && c.tabId !== shownTab ? " disabled" : ""}><span class="agent-history-title">${escapeHtml(c.title || "Untitled chat")}</span><span class="agent-history-meta">${escapeHtml(meta)}</span></button><button type="button" class="agent-history-delete" data-delete="${c.id}" aria-label="Delete chat" title="Delete chat"${busy ? " disabled" : ""}>×</button></li>`;
      })
      .join("")}</ul>`;
  };

  let frame = 0;
  const sync = (): void => {
    frame = 0;
    historyToggle.setAttribute("aria-expanded", String(showingHistory));
    historyPanel.hidden = !showingHistory;
    if (showingHistory) {
      historyPanel.innerHTML = historyHtml();
    }
    updateComposer();
    const chat = shownChat();
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    if (!chat || chat.log.length === 0) {
      log.innerHTML = emptyHtml();
      rendered = { chatId: chat?.id, nodes: [] };
    } else {
      if (rendered.chatId !== chat.id || rendered.nodes.length > chat.log.length) {
        log.innerHTML = "";
        rendered = { chatId: chat.id, nodes: [] };
      }
      const last = rendered.nodes.length - 1;
      const lastEntry = chat.log[last];
      const lastNode = rendered.nodes[last];
      if (lastEntry && lastNode) {
        lastNode.innerHTML = entryHtml(lastEntry);
      }
      for (const entry of chat.log.slice(rendered.nodes.length)) {
        const node = document.createElement("div");
        node.className = LOG_CLASS[entry.kind];
        node.innerHTML = entryHtml(entry);
        log.append(node);
        rendered.nodes.push(node);
      }
    }
    working.remove();
    if (chat && running.has(chat.id)) {
      log.append(working);
    }
    if (atBottom || !chat || rendered.chatId !== chat.id) {
      log.scrollTop = log.scrollHeight;
    }
  };
  const scheduleSync = (): void => {
    frame ||= requestAnimationFrame(sync);
  };

  const chatForShownTab = (): Chat => {
    const existing = shownChat();
    if (existing) {
      return existing;
    }
    const chat: Chat = { id: newId(), tabId: shownTab, title: "", updated: Date.now(), messages: [], log: [] };
    store.chats.push(chat);
    store.current[shownTab] = chat.id;
    return chat;
  };

  const run = async (text: string): Promise<void> => {
    const apiKey = localStorage.getItem(KEY_STORAGE) ?? "";
    if (!modelInput.value.trim() && !localStorage.getItem(MODEL_STORAGE)) {
      await loadModels();
    }
    const model = modelInput.value.trim() || localStorage.getItem(MODEL_STORAGE) || "";
    const chat = chatForShownTab();
    if (!apiKey || !model) {
      showSettings(true);
      chat.log.push({ kind: "error", text: !apiKey ? "Add your OpenRouter API key first." : "Pick a model first." });
      sync();
      return;
    }
    chat.title ||= chatTitle(text);
    chat.updated = Date.now();
    chat.log.push({ kind: "user", text });
    const controller = new AbortController();
    running.set(chat.id, controller);
    sync();
    save();
    let streaming: LogEntry | undefined;
    const push = (entry: LogEntry): void => {
      chat.log.push(entry);
      chat.updated = Date.now();
      scheduleSync();
      scheduleSave();
    };
    try {
      await sessionFor(chat).send(text, {
        apiKey,
        model,
        context: contextFor(chat.tabId),
        signal: controller.signal,
        onEvent: (event) => {
          if (event.k === "assistant") {
            streaming = undefined;
          } else if (event.k === "text") {
            if (!streaming) {
              streaming = { kind: "assistant", text: "" };
              push(streaming);
            }
            streaming.text += event.text;
            scheduleSync();
          } else if (event.k === "tool") {
            streaming = undefined;
            push({ kind: event.ok ? "tool" : "tool-failed", text: event.summary });
          } else {
            push({ kind: "error", text: "Stopped after many steps. Send a message to let the agent continue." });
          }
        },
      });
    } catch (e) {
      const aborted = e instanceof DOMException && e.name === "AbortError";
      push(aborted ? { kind: "tool", text: "Stopped." } : { kind: "error", text: e instanceof Error ? e.message : String(e) });
    } finally {
      running.delete(chat.id);
      save();
      sync();
      if (shownChat() === chat && !panel.hidden) {
        input.focus();
      }
    }
  };

  const showTab = (tabId: string): void => {
    shownTab = tabId;
    sync();
  };

  const open = (): void => {
    onOpen();
    panel.hidden = false;
    toggle.setAttribute("aria-expanded", "true");
    const key = localStorage.getItem(KEY_STORAGE) ?? "";
    keyInput.value = key;
    modelInput.value ||= localStorage.getItem(MODEL_STORAGE) ?? "";
    showSettings(!key);
    sync();
    void loadModels();
    (key ? input : keyInput).focus();
  };

  const close = (): void => {
    panel.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
  };

  input.addEventListener("input", fitInput);
  historyToggle.addEventListener("click", () => {
    showingHistory = !showingHistory;
    sync();
  });
  historyPanel.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const deleteId = target?.closest<HTMLElement>("[data-delete]")?.dataset.delete;
    const openId = target?.closest<HTMLElement>("[data-chat]")?.dataset.chat;
    if (deleteId) {
      store.chats = store.chats.filter((c) => c.id !== deleteId);
      sessions.delete(deleteId);
      for (const [tab, id] of Object.entries(store.current)) {
        if (id === deleteId) {
          delete store.current[tab];
        }
      }
      save();
      sync();
    } else if (openId) {
      const chat = store.chats.find((c) => c.id === openId);
      if (!chat) {
        return;
      }
      for (const [tab, id] of Object.entries(store.current)) {
        if (id === openId) {
          delete store.current[tab];
        }
      }
      chat.tabId = shownTab;
      store.current[shownTab] = chat.id;
      showingHistory = false;
      save();
      sync();
      input.focus();
    }
  });

  settings.addEventListener("submit", (event) => {
    event.preventDefault();
    const key = keyInput.value.trim();
    if (key) {
      localStorage.setItem(KEY_STORAGE, key);
    }
    if (modelInput.value.trim()) {
      localStorage.setItem(MODEL_STORAGE, modelInput.value.trim());
    }
    showSettings(false);
    sync();
    input.focus();
  });
  modelInput.addEventListener("change", () => {
    if (modelInput.value.trim()) {
      localStorage.setItem(MODEL_STORAGE, modelInput.value.trim());
    }
  });
  keyShow.addEventListener("click", () => {
    const hidden = keyInput.type === "password";
    keyInput.type = hidden ? "text" : "password";
    keyShow.textContent = hidden ? "Hide" : "Show";
  });
  forget.addEventListener("click", () => {
    localStorage.removeItem(KEY_STORAGE);
    keyInput.value = "";
    sync();
    keyInput.focus();
  });
  settingsToggle.addEventListener("click", () => showSettings(settings.hidden === true));
  newChat.addEventListener("click", () => {
    delete store.current[shownTab];
    showingHistory = false;
    save();
    sync();
    input.focus();
  });
  inputForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const chat = shownChat();
    const controller = chat ? running.get(chat.id) : undefined;
    if (controller) {
      controller.abort();
      return;
    }
    const text = input.value.trim();
    if (text) {
      showingHistory = false;
      input.value = "";
      fitInput();
      sync();
      void run(text);
    }
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      inputForm.requestSubmit();
    }
  });
  closeButton.addEventListener("click", close);
  panel.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      close();
      toggle.focus();
    }
  });
  toggle.addEventListener("click", () => (panel.hidden ? open() : close()));
  return { open, close, showTab };
};
