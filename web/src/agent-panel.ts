import { AgentSession } from "../../src/agent/agent";
import { fetchToolModels, type ModelInfo } from "../../src/agent/openrouter";
import type { AgentContext } from "../../src/agent/tools";
import { renderMarkdown } from "./markdown";

const KEY_STORAGE = "solder.openrouter.key";
const MODEL_STORAGE = "solder.openrouter.model";

const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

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

export const createAgentPanel = (panel: HTMLElement, toggle: HTMLButtonElement, contextForRun: () => AgentContext, onOpen: () => void): { open: () => void; close: () => void } => {
  panel.innerHTML = `<div class="docs-head agent-head">
  <h2 class="agent-title">Agent</h2>
  <button type="button" class="docs-back agent-settings-toggle" aria-expanded="false">Settings</button>
  <button type="button" class="docs-back agent-new">New chat</button>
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

  const session = new AgentSession();
  let running: AbortController | undefined;
  let modelsLoaded = false;

  const showSettings = (visible: boolean): void => {
    settings.hidden = !visible;
    settingsToggle.setAttribute("aria-expanded", String(visible));
  };

  const emptyState = (): void => {
    const hasKey = Boolean(localStorage.getItem(KEY_STORAGE));
    log.innerHTML = hasKey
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

  const append = (className: string, html: string): HTMLElement => {
    const empty = log.querySelector(".agent-empty");
    empty?.remove();
    const node = document.createElement("div");
    node.className = className;
    node.innerHTML = html;
    log.append(node);
    if (working.isConnected) {
      log.append(working);
    }
    log.scrollTop = log.scrollHeight;
    return node;
  };

  const fitInput = (): void => {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
  };

  const setRunning = (active: boolean): void => {
    send.textContent = active ? "Stop" : "Send";
    send.classList.toggle("agent-stop", active);
    send.setAttribute("aria-label", active ? "Stop the agent" : "Send message");
    hint.textContent = active ? "The agent is working on the program" : "Enter sends, Shift+Enter adds a line";
    if (active) {
      log.append(working);
      log.scrollTop = log.scrollHeight;
    } else {
      working.remove();
    }
    input.disabled = active;
    newChat.disabled = active;
  };

  const run = async (text: string): Promise<void> => {
    const apiKey = localStorage.getItem(KEY_STORAGE) ?? "";
    if (!modelInput.value.trim() && !localStorage.getItem(MODEL_STORAGE)) {
      await loadModels();
    }
    const model = modelInput.value.trim() || localStorage.getItem(MODEL_STORAGE) || "";
    if (!apiKey || !model) {
      showSettings(true);
      append("agent-error", !apiKey ? "Add your OpenRouter API key first." : "Pick a model first.");
      return;
    }
    append("agent-user", escapeHtml(text).replace(/\n/g, "<br>"));
    running = new AbortController();
    setRunning(true);
    type Message = { node: HTMLElement; text: string; frame: number };
    let current: Message | undefined;
    const render = (message: Message): void => {
      message.node.innerHTML = renderMarkdown(message.text);
      message.frame = 0;
      log.scrollTop = log.scrollHeight;
    };
    const flush = (): void => {
      if (current) {
        render(current);
      }
    };
    try {
      await session.send(text, {
        apiKey,
        model,
        context: contextForRun(),
        signal: running.signal,
        onEvent: (event) => {
          if (event.k === "assistant") {
            flush();
            current = undefined;
          } else if (event.k === "text") {
            const message = current ?? { node: append("agent-assistant doc-body", ""), text: "", frame: 0 };
            current = message;
            message.text += event.text;
            message.frame ||= requestAnimationFrame(() => render(message));
          } else if (event.k === "tool") {
            flush();
            current = undefined;
            append(`agent-tool${event.ok ? "" : " agent-tool-failed"}`, escapeHtml(event.summary));
          } else {
            append("agent-error", "Stopped after many steps. Send a message to let the agent continue.");
          }
        },
      });
      flush();
    } catch (e) {
      flush();
      const aborted = e instanceof DOMException && e.name === "AbortError";
      append(aborted ? "agent-tool" : "agent-error", aborted ? "Stopped." : escapeHtml(e instanceof Error ? e.message : String(e)));
    } finally {
      running = undefined;
      setRunning(false);
      input.focus();
    }
  };

  const open = (): void => {
    onOpen();
    panel.hidden = false;
    toggle.setAttribute("aria-expanded", "true");
    const key = localStorage.getItem(KEY_STORAGE) ?? "";
    keyInput.value = key;
    modelInput.value ||= localStorage.getItem(MODEL_STORAGE) ?? "";
    showSettings(!key);
    if (!log.childElementCount) {
      emptyState();
    }
    void loadModels();
    (key ? input : keyInput).focus();
  };

  const close = (): void => {
    panel.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
  };

  input.addEventListener("input", fitInput);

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
    if (log.querySelector(".agent-empty")) {
      emptyState();
    }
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
    emptyState();
    keyInput.focus();
  });
  settingsToggle.addEventListener("click", () => showSettings(settings.hidden === true));
  newChat.addEventListener("click", () => {
    session.reset();
    log.innerHTML = "";
    emptyState();
    input.focus();
  });
  inputForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (running) {
      running.abort();
      return;
    }
    const text = input.value.trim();
    if (text) {
      input.value = "";
      fitInput();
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
    if (event.key === "Escape" && !running) {
      close();
      toggle.focus();
    }
  });
  toggle.addEventListener("click", () => (panel.hidden ? open() : close()));
  return { open, close };
};
