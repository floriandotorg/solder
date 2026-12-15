import "@fontsource/chakra-petch/500.css";
import "@fontsource/chakra-petch/600.css";
import "@fontsource-variable/martian-mono/wdth.css";
import "katex/dist/katex.min.css";
import "./style.css";
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, type Completion as CmCompletion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { defaultKeymap, history as undoHistory, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, indentOnInput, indentUnit } from "@codemirror/language";
import { lintGutter, setDiagnostics } from "@codemirror/lint";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { EditorSelection, EditorState } from "@codemirror/state";
import { drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, hoverTooltip, keymap, lineNumbers } from "@codemirror/view";
import { game } from "../../src/game";
import { DEFAULT_LEVEL, LEVELS, type Level } from "../../src/level";
import { completeAt, type CompletionKind } from "../../src/service/completions";
import type { Diagnostic } from "../../src/service/diagnostics";
import { hoverAt, ic10HoverAt } from "../../src/service/hover";
import type { AgentContext, CompileSummary } from "../../src/agent/tools";
import { createAgentPanel } from "./agent-panel";
import { createDocsPanel } from "./docs";
import { highlighting, ic10, solder } from "./languages";
import { highlightSolder, renderMarkdown } from "./markdown";
import { setupResizers } from "./resize";
import { createTabs } from "./tabs";
import type { CompiledOutput, CompileResponse } from "./protocol";

const element = <T extends HTMLElement>(id: string, type: { new (): T }): T => {
  const found = document.getElementById(id);
  if (!(found instanceof type)) {
    throw new Error(`#${id} missing`);
  }
  return found;
};

const ui = {
  editor: element("editor", HTMLDivElement),
  output: element("output", HTMLDivElement),
  examples: element("examples", HTMLSelectElement),
  share: element("share", HTMLButtonElement),
  sourceLink: element("source-link", HTMLAnchorElement),
  bench: element("bench", HTMLElement),
  chipPane: element("chip-pane", HTMLElement),
  chipToggle: element("chip-toggle", HTMLButtonElement),
  chipClose: element("chip-close", HTMLButtonElement),
  confirm: element("confirm", HTMLDialogElement),
  confirmTitle: element("confirm-title", HTMLHeadingElement),
  confirmText: element("confirm-text", HTMLParagraphElement),
  confirmOk: element("confirm-ok", HTMLButtonElement),
  confirmCancel: element("confirm-cancel", HTMLButtonElement),
  docsToggle: element("docs-toggle", HTMLButtonElement),
  docsPanel: element("docs-panel", HTMLElement),
  agentToggle: element("agent-toggle", HTMLButtonElement),
  agentPanel: element("agent-panel", HTMLElement),
  copy: element("copy", HTMLButtonElement),
  level: element("level", HTMLSelectElement),
  hint: element("hint", HTMLParagraphElement),
  count: element("count", HTMLSpanElement),
  meter: element("meter", HTMLDivElement),
  status: element("status", HTMLButtonElement),
  details: element("details", HTMLSpanElement),
  version: element("version", HTMLSpanElement),
  cursor: element("cursor", HTMLSpanElement),
  tabs: element("tabs", HTMLDivElement),
};

const LINE_LIMIT = game.limits.lines;

const loadExamples = (): Map<string, string> => {
  const modules: Record<string, unknown> = {
    ...import.meta.glob("../../examples/*.solder", { query: "?raw", import: "default", eager: true }),
    ...import.meta.glob("../../bench/programs/*.solder", { query: "?raw", import: "default", eager: true }),
  };
  const examples = new Map<string, string>();
  for (const [path, source] of Object.entries(modules)) {
    const name = /([^/]+)\.solder$/.exec(path)?.[1];
    if (name && typeof source === "string" && !examples.has(name)) {
      examples.set(name, source);
    }
  }
  return new Map([...examples].sort(([a], [b]) => a.localeCompare(b)));
};

const examples = loadExamples();
const EMPTY_EXAMPLE = "empty";
const EMPTY_PROGRAM = "fn main() {\n  \n}\n";
const EMPTY_CURSOR = EMPTY_PROGRAM.indexOf("\n  ") + 3;

const startOf = (doc: string): number => (doc === EMPTY_PROGRAM ? EMPTY_CURSOR : 0);

const isBlank = (source: string): boolean => source.replace(/\/\/[^\n]*/g, "").trim() === "";

const confirmReplace = (title: string, text: string, ok: string): Promise<boolean> =>
  new Promise((resolve) => {
    ui.confirmTitle.textContent = title;
    ui.confirmText.textContent = text;
    ui.confirmOk.textContent = ok;
    ui.confirm.returnValue = "";
    ui.confirm.addEventListener("close", () => resolve(ui.confirm.returnValue === "ok"), { once: true });
    ui.confirm.showModal();
    ui.confirmCancel.focus();
  });

const encodeShare = async (source: string): Promise<string> => {
  const stream = new Blob([source]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const decodeShare = async (encoded: string): Promise<string> => {
  const binary = atob(encoded.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Response(stream).text();
};

const sharedFromUrl = async (): Promise<string | undefined> => {
  const shared = /^#code=(.+)$/.exec(location.hash)?.[1];
  history.replaceState(null, "", location.pathname + location.search);
  if (!shared) {
    return undefined;
  }
  try {
    return await decodeShare(shared);
  } catch {
    return undefined;
  }
};

const completionType: Record<CompletionKind, string> = {
  keyword: "keyword",
  type: "type",
  property: "property",
  function: "function",
  enum: "class",
  variant: "enum",
  variable: "variable",
  constant: "constant",
  device: "variable",
  module: "namespace",
};

const docsPanel = createDocsPanel(ui.docsPanel, ui.docsToggle, () => agentPanel?.close());

const docNode = (markdown: string, docId: string | undefined, title?: string, signature?: string, externalUrl?: string): HTMLElement => {
  const node = document.createElement("div");
  node.className = "doc-popup";
  node.innerHTML = `${title ? `<div class="doc-popup-title">${title.replace(/</g, "&lt;")}</div>` : ""}${signature ? `<pre class="doc-code doc-signature"><code>${highlightSolder(signature)}</code></pre>` : ""}<div class="doc-body">${renderMarkdown(markdown)}</div>`;
  if (docId || externalUrl) {
    const links = document.createElement("div");
    links.className = "doc-links";
    if (docId) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "doc-open";
      button.textContent = "Open in docs";
      button.addEventListener("mousedown", (event) => {
        event.preventDefault();
        docsPanel.open(docId);
      });
      links.append(button);
    }
    if (externalUrl) {
      const link = document.createElement("a");
      link.className = "doc-open";
      link.href = externalUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "Stationeers Wiki ↗";
      links.append(link);
    }
    node.append(links);
  }
  return node;
};

const solderHover = hoverTooltip((view, pos) => {
  const hover = hoverAt(view.state.doc.toString(), pos);
  if (!hover) {
    return null;
  }
  return { pos: hover.from, end: hover.to, above: true, create: () => ({ dom: docNode(hover.markdown, hover.docId, hover.title, hover.signature, hover.externalUrl) }) };
});

const ic10Hover = hoverTooltip((view, pos) => {
  const hover = ic10HoverAt(view.state.doc.toString(), pos);
  if (!hover) {
    return null;
  }
  return { pos: hover.from, end: hover.to, above: true, create: () => ({ dom: docNode(hover.markdown, hover.docId, hover.title, hover.signature) }) };
});

const openDocsAtCursor = (view: EditorView): boolean => {
  const hover = hoverAt(view.state.doc.toString(), view.state.selection.main.head);
  docsPanel.open(hover?.docId);
  return true;
};

const openIc10DocsAtCursor = (view: EditorView): boolean => {
  const hover = ic10HoverAt(view.state.doc.toString(), view.state.selection.main.head);
  docsPanel.open(hover?.docId);
  return true;
};

const solderCompletions = (context: CompletionContext): CompletionResult | null => {
  const source = context.state.doc.toString();
  const result = completeAt(source, context.pos);
  if (!result) {
    return null;
  }
  const word = source.slice(result.from, context.pos);
  if (word && result.options.some((o) => o.label === word) && !result.options.some((o) => o.label !== word && o.label.startsWith(word))) {
    return null;
  }
  const typed = result.from < context.pos;
  const triggered = /([.:]|\bat)\s*$/.test(source.slice(Math.max(0, result.from - 8), result.from));
  if (!typed && !triggered && !context.explicit) {
    return null;
  }
  return {
    from: result.from,
    validFor: /^\w*$/,
    options: result.options.map(
      (o): CmCompletion => ({
        label: o.label,
        type: completionType[o.kind],
        detail: o.detail,
        info: o.info || o.externalUrl ? () => docNode(o.info ?? "", o.docId, undefined, undefined, o.externalUrl) : undefined,
        apply: o.apply,
        boost: o.kind === "variable" || o.kind === "property" ? 1 : 0,
      }),
    ),
  };
};

const theme = EditorView.theme(
  {
    "&": { height: "100%", backgroundColor: "transparent", color: "var(--solder)" },
    ".cm-scroller": { fontFamily: "var(--code)", lineHeight: "1.6" },
    ".cm-content": { caretColor: "var(--hazard)", padding: "12px 0" },
    ".cm-cursor": { borderLeftColor: "var(--hazard)", borderLeftWidth: "2px" },
    ".cm-gutters": { backgroundColor: "transparent", color: "var(--dim)", border: "none" },
    ".cm-lineNumbers .cm-gutterElement": { padding: "0 12px 0 16px" },
    ".cm-activeLine": { backgroundColor: "rgba(255, 255, 255, 0.035)" },
    ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--solder)" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "rgba(242, 182, 48, 0.22)" },
    ".cm-matchingBracket": { backgroundColor: "rgba(118, 208, 188, 0.18)", outline: "none" },
    ".cm-selectionMatch": { backgroundColor: "rgba(143, 184, 240, 0.14)" },
    ".cm-tooltip": { backgroundColor: "var(--panel-raised)", border: "1px solid var(--rail)", color: "var(--solder)" },
    ".cm-tooltip-autocomplete > ul": { fontFamily: "var(--code)", maxHeight: "18em" },
    ".cm-tooltip-autocomplete > ul > li": { padding: "2px 10px 2px 6px" },
    ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--hazard)", color: "var(--hull)" },
    ".cm-completionDetail": { color: "var(--dim)", fontStyle: "normal", marginLeft: "1em" },
    "li[aria-selected] .cm-completionDetail": { color: "var(--hull)" },
    ".cm-completionMatchedText": { textDecoration: "none", color: "var(--hazard)" },
    "li[aria-selected] .cm-completionMatchedText": { color: "inherit", fontWeight: "700" },
    ".cm-completionInfo": { fontFamily: "var(--ui)", maxWidth: "30em", padding: "0", lineHeight: "1.45" },
    ".cm-tooltip-hover": { maxWidth: "480px" },
    ".cm-diagnostic-error": { borderLeftColor: "var(--fault)" },
    ".cm-lintRange-error": { backgroundImage: "none", textDecoration: "underline wavy var(--fault)", textUnderlineOffset: "3px" },
    ".cm-lint-marker-error": { content: "none" },
    ".cm-panels": { backgroundColor: "var(--panel-raised)", color: "var(--solder)" },
  },
  { dark: true },
);

let compileTimer: ReturnType<typeof setTimeout> | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

const showCursor = (state: EditorState): void => {
  const head = state.selection.main.head;
  const line = state.doc.lineAt(head);
  ui.cursor.textContent = `Line ${line.number}, column ${head - line.from + 1}`;
};

const makeState = (doc: string): EditorState =>
  EditorState.create({
    doc,
    selection: { anchor: startOf(doc) },
    extensions: [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      undoHistory(),
      drawSelection(),
      indentOnInput(),
      indentUnit.of("  "),
      EditorState.tabSize.of(2),
      bracketMatching(),
      closeBrackets(),
      highlightSelectionMatches(),
      autocompletion({ override: [solderCompletions], icons: false, activateOnTyping: true }),
      lintGutter(),
      keymap.of([{ key: "F1", run: openDocsAtCursor }, ...closeBracketsKeymap, ...completionKeymap, ...searchKeymap, ...historyKeymap, ...defaultKeymap, indentWithTab]),
      solderHover,
      solder,
      highlighting,
      theme,
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ "aria-label": "Solder source" }),
      EditorView.updateListener.of((update) => {
        if (update.selectionSet || update.docChanged) {
          showCursor(update.state);
        }
        if (update.docChanged) {
          scheduleCompile();
        }
      }),
    ],
  });

const sourceView = new EditorView({ parent: ui.editor, state: makeState("") });

const outputView = new EditorView({
  parent: ui.output,
  state: EditorState.create({
    doc: "",
    extensions: [
      lineNumbers({ formatNumber: (n) => String(n - 1) }),
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      EditorView.contentAttributes.of({ "aria-label": "IC10 output", tabindex: "0" }),
      keymap.of([{ key: "F1", run: openIc10DocsAtCursor }]),
      ic10Hover,
      ic10,
      highlighting,
      theme,
    ],
  }),
});

const cells = Array.from({ length: LINE_LIMIT }, () => {
  const cell = document.createElement("span");
  ui.meter.append(cell);
  return cell;
});

let currentCode = "";
let lastError: Diagnostic | undefined;

const showOutput = (output: CompiledOutput, final: boolean): void => {
  currentCode = output.code;
  outputView.dispatch({ changes: { from: 0, to: outputView.state.doc.length, insert: output.code } });
  ui.output.classList.remove("stale");
  ui.copy.disabled = output.code.length === 0;
  const over = output.lines > LINE_LIMIT;
  ui.count.textContent = `${output.lines} / ${LINE_LIMIT} lines`;
  ui.count.classList.toggle("over", over);
  ui.meter.classList.toggle("over", over);
  ui.meter.setAttribute("aria-valuenow", String(output.lines));
  cells.forEach((cell, n) => {
    cell.classList.toggle("used", n < output.lines);
  });
  const tooLong = output.code.split("\n").findIndex((line) => line.length > game.limits.lineLength);
  const problems = [
    over ? `Too long for one IC: ${output.lines} of ${LINE_LIMIT} lines.` : "",
    output.chars > game.limits.fileSize ? `Too large for one IC: ${output.chars} of ${game.limits.fileSize} characters.` : "",
    tooLong >= 0 ? `Line ${tooLong} has more than ${game.limits.lineLength} characters.` : "",
  ].filter(Boolean);
  setStatus(problems.length ? "warn" : final ? "ok" : "busy", problems[0] ?? (final ? DONE_TEXT[level] : "Still optimizing"));
  ui.details.textContent = [`${output.chars} characters`, `${Math.max(1, Math.round(output.ms))} ms`, output.encoding ? `enum encoding ${output.encoding}` : ""].filter(Boolean).join("   ");
};

const setStatus = (kind: "ok" | "busy" | "warn" | "error", text: string): void => {
  ui.status.dataset.kind = kind;
  ui.status.textContent = text;
  ui.status.disabled = kind !== "error";
};

const lineOf = (offset: number): number => sourceView.state.doc.lineAt(Math.min(offset, sourceView.state.doc.length)).number;

const showError = (diagnostic: Diagnostic): void => {
  lastError = diagnostic;
  sourceView.dispatch(setDiagnostics(sourceView.state, [{ from: diagnostic.from, to: Math.max(diagnostic.to, diagnostic.from), severity: "error", message: diagnostic.message }]));
  ui.output.classList.toggle("stale", currentCode.length > 0);
  ui.copy.disabled = true;
  setStatus("error", `Line ${lineOf(diagnostic.from)}: ${diagnostic.message}`);
  ui.details.textContent = currentCode ? "The IC10 output shows the last version without errors" : "";
};

const createWorker = (): Worker => {
  const created = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  created.addEventListener("message", (event: MessageEvent<CompileResponse>) => handle(event.data));
  return created;
};

let worker = createWorker();
const LEVEL_STORAGE = "solder.level";
const JUMP_HINT = "Paste it into the IC editor unchanged. Jump targets are line numbers, and <code>j -3</code> means: wait one tick, then continue at line 3.";
const LEVEL_HINTS: Record<Level, string> = {
  0: "Readable code without optimization. Jumps use labels and devices keep their names. Paste it into the IC editor unchanged.",
  1: JUMP_HINT,
  2: `${JUMP_HINT} Experimental: this level also relies on game behavior that was checked against the game code but is not proven for every device.`,
};
const DONE_TEXT: Record<Level, string> = { 0: "Compiled without optimization", 1: "Compiled and optimized", 2: "Compiled and optimized, experimental" };
const parseLevel = (text: string | null): Level => LEVELS.find((candidate) => String(candidate) === text) ?? DEFAULT_LEVEL;
let level = parseLevel(localStorage.getItem(LEVEL_STORAGE));
let busy = false;
let jobId = 0;
let busyTimer: ReturnType<typeof setTimeout> | undefined;

const handle = (response: CompileResponse): void => {
  if (response.id !== jobId) {
    return;
  }
  if (response.phase !== "draft") {
    busy = false;
    clearTimeout(busyTimer);
  }
  if (response.phase === "error") {
    showError(response.diagnostic);
    return;
  }
  if (response.phase === "crash") {
    setStatus("error", `Internal compiler error: ${response.message}`);
    return;
  }
  lastError = undefined;
  sourceView.dispatch(setDiagnostics(sourceView.state, []));
  showOutput(response.output, response.phase === "final");
};

const showBlank = (): void => {
  lastError = undefined;
  sourceView.dispatch(setDiagnostics(sourceView.state, []));
  showOutput({ code: "", lines: 0, chars: 0, ms: 0, encoding: "" }, true);
  setStatus("ok", "Empty program. Start typing, or ask the agent");
  ui.details.textContent = "";
};

const requestCompile = (): void => {
  ++jobId;
  if (isBlank(sourceView.state.doc.toString())) {
    showBlank();
    return;
  }
  if (busy) {
    worker.terminate();
    worker = createWorker();
  }
  busy = true;
  clearTimeout(busyTimer);
  busyTimer = setTimeout(() => {
    if (busy && ui.status.dataset.kind !== "error") {
      setStatus("busy", "Compiling");
    }
  }, 250);
  worker.postMessage({ id: jobId, source: sourceView.state.doc.toString(), level });
};

const scheduleCompile = (): void => {
  if (location.hash.startsWith("#code=")) {
    history.replaceState(null, "", location.pathname + location.search);
  }
  clearTimeout(compileTimer);
  compileTimer = setTimeout(requestCompile, 120);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => tabs.save(), 400);
};

const flash = (button: HTMLButtonElement, text: string): void => {
  const original = button.dataset.label ?? button.textContent ?? "";
  button.dataset.label = original;
  button.textContent = text;
  button.classList.add("done");
  setTimeout(() => {
    button.textContent = original;
    button.classList.remove("done");
  }, 1400);
};

const copyText = async (text: string): Promise<boolean> => {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const copied = document.execCommand("copy");
    area.remove();
    return copied;
  }
};

ui.copy.addEventListener("click", async () => {
  flash(ui.copy, (await copyText(currentCode)) ? "Copied" : "Copy failed");
});

ui.share.addEventListener("click", async () => {
  const encoded = await encodeShare(sourceView.state.doc.toString());
  const url = `${location.origin}${location.pathname}#code=${encoded}`;
  history.replaceState(null, "", url);
  flash(ui.share, (await copyText(url)) ? "Link copied" : "Link is in the address bar");
});

ui.status.addEventListener("click", () => {
  if (!lastError) {
    return;
  }
  sourceView.dispatch({ selection: EditorSelection.range(lastError.from, lastError.to), scrollIntoView: true });
  sourceView.focus();
});

const compileForAgent = (source: string): Promise<CompileSummary> =>
  new Promise((resolve) => {
    const agentWorker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    const finish = (summary: CompileSummary): void => {
      agentWorker.terminate();
      resolve(summary);
    };
    agentWorker.addEventListener("message", (event: MessageEvent<CompileResponse>) => {
      const response = event.data;
      switch (response.phase) {
        case "draft":
        case "final":
          finish({ ok: true, lines: response.output.lines, chars: response.output.chars, code: response.output.code });
          return;
        case "error": {
          const before = source.slice(0, response.diagnostic.from).split("\n");
          finish({ ok: false, line: before.length, column: (before[before.length - 1]?.length ?? 0) + 1, message: response.diagnostic.message });
          return;
        }
        case "crash":
          finish({ ok: false, line: 1, column: 1, message: `internal compiler error: ${response.message}` });
      }
    });
    agentWorker.postMessage({ id: 1, source, draftOnly: true });
  });

const replaceSource = (next: string): void => {
  const current = sourceView.state.doc.toString();
  let start = 0;
  while (start < current.length && start < next.length && current[start] === next[start]) {
    ++start;
  }
  let end = 0;
  while (end < current.length - start && end < next.length - start && current[current.length - 1 - end] === next[next.length - 1 - end]) {
    ++end;
  }
  sourceView.dispatch({
    changes: { from: start, to: current.length - end, insert: next.slice(start, next.length - end) },
    selection: { anchor: start + next.length - end - start },
    scrollIntoView: true,
    userEvent: "input.agent",
  });
};

const hasOwnWork = (source: string): boolean => !isBlank(source) && source !== EMPTY_PROGRAM && ![...examples.values()].includes(source);

const tabs = createTabs({
  bar: ui.tabs,
  view: sourceView,
  makeState,
  emptySource: EMPTY_PROGRAM,
  fallback: { name: "thermostat", source: examples.get("thermostat") ?? "fn main() {\n  yield\n  main()\n}\n" },
  confirmClose: async (name, source) => !hasOwnWork(source) || (await confirmReplace(`Close "${name}"?`, "Its program is only stored in this tab and will be lost.", "Close tab")),
  onSwitch: () => {
    showCursor(sourceView.state);
    requestCompile();
    agentPanel.showTab(tabs.activeId());
  },
});

const agentContext = (id: string): AgentContext => ({
  getSource: () => tabs.source(id) ?? "",
  setSource: (next) => (tabs.activeId() === id ? replaceSource(next) : tabs.setSource(id, next)),
  compile: compileForAgent,
});

const agentPanel = createAgentPanel(ui.agentPanel, ui.agentToggle, { contextFor: agentContext, tabName: (id) => tabs.name(id), onOpen: () => docsPanel.close() });
agentPanel.showTab(tabs.activeId());

const CHIP_STORAGE = "solder.chip.hidden";

const isHidden = (node: HTMLElement): boolean => node.hidden !== false;

const updateLayout = (): void => {
  const chipHidden = isHidden(ui.chipPane);
  ui.bench.classList.toggle("chip-hidden", chipHidden);
  ui.bench.classList.toggle("side-open", !isHidden(ui.docsPanel) || !isHidden(ui.agentPanel));
  ui.chipToggle.setAttribute("aria-expanded", String(!chipHidden));
};

const showChip = (visible: boolean): void => {
  ui.chipPane.hidden = !visible;
  localStorage.setItem(CHIP_STORAGE, visible ? "0" : "1");
  updateLayout();
};

new MutationObserver(updateLayout).observe(ui.bench, { subtree: true, attributeFilter: ["hidden"] });
const showLevel = (): void => {
  ui.level.value = String(level);
  ui.hint.innerHTML = LEVEL_HINTS[level];
};
showLevel();
ui.level.addEventListener("change", () => {
  level = parseLevel(ui.level.value);
  localStorage.setItem(LEVEL_STORAGE, String(level));
  showLevel();
  requestCompile();
});
ui.chipToggle.addEventListener("click", () => showChip(isHidden(ui.chipPane)));
ui.chipClose.addEventListener("click", () => {
  showChip(false);
  ui.chipToggle.focus();
});
ui.chipPane.hidden = localStorage.getItem(CHIP_STORAGE) === "1";
updateLayout();
setupResizers(ui.bench, ui.editor, [
  { element: ui.chipPane, column: "chip", label: "the IC10 output" },
  { element: ui.docsPanel, column: "side", label: "the documentation" },
  { element: ui.agentPanel, column: "side", label: "the agent" },
]);

const addOption = (value: string, label: string): void => {
  const option = document.createElement("option");
  option.value = value;
  option.textContent = label;
  ui.examples.append(option);
};
addOption("", "choose");
addOption(EMPTY_EXAMPLE, "empty");
for (const name of examples.keys()) {
  addOption(name, name);
}

ui.examples.addEventListener("change", () => {
  const name = ui.examples.value;
  ui.examples.value = "";
  const source = name === EMPTY_EXAMPLE ? EMPTY_PROGRAM : examples.get(name);
  if (source === undefined) {
    return;
  }
  const current = sourceView.state.doc.toString();
  const open = name === EMPTY_EXAMPLE ? undefined : tabs.findBySource(source);
  if (open) {
    tabs.activate(open);
  } else if (isBlank(current) || current === EMPTY_PROGRAM) {
    sourceView.dispatch({ changes: { from: 0, to: current.length, insert: source }, selection: { anchor: startOf(source) }, scrollIntoView: true });
    tabs.renameActive(name === EMPTY_EXAMPLE ? "untitled" : name);
    sourceView.focus();
  } else {
    tabs.open(name === EMPTY_EXAMPLE ? "untitled" : name, source);
  }
});

if (__REPOSITORY__) {
  ui.sourceLink.href = `https://github.com/${__REPOSITORY__}`;
  ui.sourceLink.hidden = false;
}

ui.version.textContent = `Game data from Stationeers ${game.gameVersion.replace(/^Update\s+/, "")}`;
ui.version.title = `${game.devices.length} devices, ${game.items.length} items, ${Object.keys(game.logicTypes).length} logic types, extracted from the game files`;

showCursor(sourceView.state);
requestCompile();
sourceView.focus();

void sharedFromUrl().then((shared) => {
  if (shared === undefined) {
    return;
  }
  const open = tabs.findBySource(shared);
  if (open) {
    tabs.activate(open);
  } else {
    tabs.open("shared", shared);
  }
});
