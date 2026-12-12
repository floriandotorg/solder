import "@fontsource/chakra-petch/500.css";
import "@fontsource/chakra-petch/600.css";
import "@fontsource-variable/martian-mono/wdth.css";
import "./style.css";
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, type Completion as CmCompletion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { defaultKeymap, history as undoHistory, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, indentOnInput, indentUnit } from "@codemirror/language";
import { lintGutter, setDiagnostics } from "@codemirror/lint";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { EditorSelection, EditorState } from "@codemirror/state";
import { drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view";
import { game } from "../../src/game";
import { completeAt, type CompletionKind } from "../../src/service/completions";
import type { Diagnostic } from "../../src/service/diagnostics";
import { highlighting, ic10, solder } from "./languages";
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
  docs: element("docs", HTMLAnchorElement),
  copy: element("copy", HTMLButtonElement),
  count: element("count", HTMLSpanElement),
  meter: element("meter", HTMLDivElement),
  status: element("status", HTMLButtonElement),
  details: element("details", HTMLSpanElement),
  version: element("version", HTMLSpanElement),
  cursor: element("cursor", HTMLSpanElement),
};

const LINE_LIMIT = game.limits.lines;
const STORAGE_KEY = "solder.source";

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

let sharedSource: string | undefined;

const initialSource = async (): Promise<string> => {
  const shared = /^#code=(.+)$/.exec(location.hash)?.[1];
  if (shared) {
    try {
      sharedSource = await decodeShare(shared);
      return sharedSource;
    } catch {
      history.replaceState(null, "", location.pathname);
    }
  }
  return localStorage.getItem(STORAGE_KEY) ?? examples.get("thermostat") ?? "fn main() {\n  yield\n  main()\n}\n";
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
};

const solderCompletions = (context: CompletionContext): CompletionResult | null => {
  const source = context.state.doc.toString();
  const result = completeAt(source, context.pos);
  if (!result) {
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
        info: o.info,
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
    ".cm-completionInfo": { fontFamily: "var(--ui)", maxWidth: "26em", padding: "8px 10px", lineHeight: "1.45" },
    ".cm-diagnostic-error": { borderLeftColor: "var(--fault)" },
    ".cm-lintRange-error": { backgroundImage: "none", textDecoration: "underline wavy var(--fault)", textUnderlineOffset: "3px" },
    ".cm-lint-marker-error": { content: "none" },
    ".cm-panels": { backgroundColor: "var(--panel-raised)", color: "var(--solder)" },
  },
  { dark: true },
);

let compileTimer: ReturnType<typeof setTimeout> | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

const sourceView = new EditorView({
  parent: ui.editor,
  state: EditorState.create({
    doc: "",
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
      keymap.of([...closeBracketsKeymap, ...completionKeymap, ...searchKeymap, ...historyKeymap, ...defaultKeymap, indentWithTab]),
      solder,
      highlighting,
      theme,
      EditorView.contentAttributes.of({ "aria-label": "Solder-Quelltext" }),
      EditorView.updateListener.of((update) => {
        if (update.selectionSet || update.docChanged) {
          const head = update.state.selection.main.head;
          const line = update.state.doc.lineAt(head);
          ui.cursor.textContent = `Zeile ${line.number}, Spalte ${head - line.from + 1}`;
        }
        if (update.docChanged) {
          scheduleCompile();
        }
      }),
    ],
  }),
});

const outputView = new EditorView({
  parent: ui.output,
  state: EditorState.create({
    doc: "",
    extensions: [
      lineNumbers({ formatNumber: (n) => String(n - 1) }),
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      EditorView.contentAttributes.of({ "aria-label": "IC10-Ausgabe", tabindex: "0" }),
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
  ui.count.textContent = `${output.lines} / ${LINE_LIMIT} Zeilen`;
  ui.count.classList.toggle("over", over);
  ui.meter.classList.toggle("over", over);
  ui.meter.setAttribute("aria-valuenow", String(output.lines));
  cells.forEach((cell, n) => {
    cell.classList.toggle("used", n < output.lines);
  });
  const tooLong = output.code.split("\n").findIndex((line) => line.length > game.limits.lineLength);
  const problems = [
    over ? `Zu lang für einen IC: ${output.lines} von ${LINE_LIMIT} Zeilen.` : "",
    output.chars > game.limits.fileSize ? `Zu groß für einen IC: ${output.chars} von ${game.limits.fileSize} Zeichen.` : "",
    tooLong >= 0 ? `Zeile ${tooLong} hat mehr als ${game.limits.lineLength} Zeichen.` : "",
  ].filter(Boolean);
  setStatus(problems.length ? "warn" : final ? "ok" : "busy", problems[0] ?? (final ? "Kompiliert und optimiert" : "Optimiere weiter"));
  ui.details.textContent = [`${output.chars} Zeichen`, `${Math.max(1, Math.round(output.ms))} ms`, output.encoding ? `Enum-Kodierung ${output.encoding}` : ""].filter(Boolean).join("   ");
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
  setStatus("error", `Zeile ${lineOf(diagnostic.from)}: ${diagnostic.message}`);
  ui.details.textContent = currentCode ? "Die IC10-Ausgabe zeigt den letzten fehlerfreien Stand" : "";
};

const createWorker = (): Worker => {
  const created = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  created.addEventListener("message", (event: MessageEvent<CompileResponse>) => handle(event.data));
  return created;
};

let worker = createWorker();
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
    setStatus("error", `Interner Compilerfehler: ${response.message}`);
    return;
  }
  lastError = undefined;
  sourceView.dispatch(setDiagnostics(sourceView.state, []));
  showOutput(response.output, response.phase === "final");
};

const requestCompile = (): void => {
  ++jobId;
  if (busy) {
    worker.terminate();
    worker = createWorker();
  }
  busy = true;
  clearTimeout(busyTimer);
  busyTimer = setTimeout(() => {
    if (busy && ui.status.dataset.kind !== "error") {
      setStatus("busy", "Kompiliere");
    }
  }, 250);
  worker.postMessage({ id: jobId, source: sourceView.state.doc.toString() });
};

const scheduleCompile = (): void => {
  if (location.hash.startsWith("#code=") && sourceView.state.doc.toString() !== sharedSource) {
    history.replaceState(null, "", location.pathname + location.search);
  }
  clearTimeout(compileTimer);
  compileTimer = setTimeout(requestCompile, 120);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => localStorage.setItem(STORAGE_KEY, sourceView.state.doc.toString()), 400);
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
  flash(ui.copy, (await copyText(currentCode)) ? "Kopiert" : "Kopieren fehlgeschlagen");
});

ui.share.addEventListener("click", async () => {
  const encoded = await encodeShare(sourceView.state.doc.toString());
  const url = `${location.origin}${location.pathname}#code=${encoded}`;
  sharedSource = sourceView.state.doc.toString();
  history.replaceState(null, "", url);
  flash(ui.share, (await copyText(url)) ? "Link kopiert" : "Link steht in der Adresszeile");
});

ui.status.addEventListener("click", () => {
  if (!lastError) {
    return;
  }
  sourceView.dispatch({ selection: EditorSelection.range(lastError.from, lastError.to), scrollIntoView: true });
  sourceView.focus();
});

const placeholder = document.createElement("option");
placeholder.textContent = "auswählen";
placeholder.value = "";
ui.examples.append(placeholder);
for (const name of examples.keys()) {
  const option = document.createElement("option");
  option.value = name;
  option.textContent = name;
  ui.examples.append(option);
}
ui.examples.addEventListener("change", () => {
  const source = examples.get(ui.examples.value);
  if (source !== undefined) {
    sourceView.dispatch({ changes: { from: 0, to: sourceView.state.doc.length, insert: source }, selection: { anchor: 0 }, scrollIntoView: true });
    sourceView.focus();
  }
  ui.examples.value = "";
});

if (__REPOSITORY__) {
  ui.docs.href = `https://github.com/${__REPOSITORY__}#readme`;
  ui.docs.hidden = false;
}

ui.version.textContent = `Spieldaten aus Stationeers ${game.gameVersion.replace(/^Update\s+/, "")}`;
ui.version.title = `${game.devices.length} Geräte, ${game.items.length} Items, ${Object.keys(game.logicTypes).length} Logiktypen, aus den Spieldateien extrahiert`;

void initialSource().then((source) => {
  sourceView.dispatch({ changes: { from: 0, to: sourceView.state.doc.length, insert: source }, selection: { anchor: 0 } });
  sourceView.focus();
});
