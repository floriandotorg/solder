import { arrayFunctionDocs, arrayMethodDocs, builtinDocs } from "../../src/service/builtins";
import { guides } from "../../src/service/guides";
import { builtinId, docEntry, docIndex, guideId, memberId, methodId, moduleId, type DocEntry } from "../../src/service/docindex";
import { stdCatalog } from "../../src/std/docs";
import { highlightSolder, renderMarkdown } from "./markdown";

type View = { k: "home" } | { k: "entry"; id: string };

const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const link = (id: string, label: string, summary: string, signature?: string): string =>
  `<li><button type="button" class="doc-link" data-doc="${escapeHtml(id)}"><span class="doc-link-title">${escapeHtml(label)}</span>${signature ? `<code class="doc-link-signature">${escapeHtml(signature)}</code>` : ""}<span class="doc-link-summary">${escapeHtml(summary)}</span></button></li>`;

const homeHtml = (): string => {
  const modules = stdCatalog()
    .map((m) => link(moduleId(m.name), `std.${m.name}`, m.summary))
    .join("");
  const builtins = [...builtinDocs, ...arrayFunctionDocs].map((b) => link(builtinId(b.name), b.name, docEntry(builtinId(b.name))?.summary ?? "", b.signature)).join("");
  const methods = arrayMethodDocs.map((b) => link(methodId(b.name), docEntry(methodId(b.name))?.title ?? b.name, docEntry(methodId(b.name))?.summary ?? "", b.signature)).join("");
  const guideLinks = guides.map((g) => link(guideId(g.id), g.title, g.summary)).join("");
  return `<p class="doc-intro">Import a module with <code>import std.math</code> and call its functions as <code>math.hypot(3, 4)</code>, or import single names with <code>import std.math.{hypot, PI}</code>. Library functions are inlined, so imports cost no lines. Hover over a name in the editor or press F1 to open its article.</p>
<h3>Guides</h3><ul class="doc-list">${guideLinks}</ul>
<h3>Standard library</h3><ul class="doc-list">${modules}</ul>
<h3>Built-in functions</h3><ul class="doc-list">${builtins}</ul>
<h3>Array methods</h3><ul class="doc-list">${methods}</ul>`;
};

const searchHtml = (query: string): string => {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = [...docIndex().values()].filter((e) => terms.every((t) => `${e.title} ${e.summary}`.toLowerCase().includes(t)));
  const ranked = matches.sort((a, b) => Number(!a.title.toLowerCase().includes(terms[0] ?? "")) - Number(!b.title.toLowerCase().includes(terms[0] ?? "")) || a.title.localeCompare(b.title)).slice(0, 80);
  if (ranked.length === 0) {
    return `<p class="doc-intro">Nothing matches "${escapeHtml(query)}". Try a shorter word, like "pressure" or "celsius".</p>`;
  }
  return `<ul class="doc-list">${ranked.map((e) => link(e.id, e.title, e.summary, e.section === "module" ? undefined : e.signature)).join("")}</ul>`;
};

const entryHtml = (entry: DocEntry): string => {
  const crumbs = entry.section === "member" && entry.module ? `<button type="button" class="doc-crumb" data-doc="${moduleId(entry.module)}">std.${escapeHtml(entry.module)}</button>` : entry.section === "builtin" ? `<span class="doc-crumb-text">Built-in function</span>` : entry.section === "method" ? `<span class="doc-crumb-text">Array method</span>` : entry.section === "guide" ? `<span class="doc-crumb-text">Guide</span>` : `<span class="doc-crumb-text">Module</span>`;
  const usage =
    entry.section === "module" && entry.module
      ? `<pre class="doc-code"><code>${highlightSolder(`import std.${entry.module}`)}</code></pre>`
      : entry.signature
        ? `<pre class="doc-code doc-signature"><code>${highlightSolder(entry.signature)}</code></pre>`
        : "";
  const members =
    entry.section === "module" && entry.module
      ? (() => {
          const module = stdCatalog().find((m) => m.name === entry.module);
          const items = module?.members ?? [];
          const constants = items.filter((m) => m.kind === "const");
          const functions = items.filter((m) => m.kind === "fn");
          const list = (title: string, list: typeof items): string =>
            list.length ? `<h3>${title}</h3><ul class="doc-list">${list.map((m) => link(memberId(m.module, m.name), m.name, m.summary, m.kind === "fn" ? m.signature.replace(/^fn\s+/, "") : undefined)).join("")}</ul>` : "";
          return list("Functions", functions) + list("Constants", constants);
        })()
      : "";
  const importHint = entry.section === "member" && entry.module ? `<p class="doc-import">Import with <code>import std.${escapeHtml(entry.module)}</code> and call as <code>${escapeHtml(entry.title)}</code>, or <code>import std.${escapeHtml(entry.title)}</code> to use it unqualified.</p>` : "";
  return `<div class="doc-crumbs">${crumbs}</div><h2 class="doc-title">${escapeHtml(entry.title)}</h2>${usage}<div class="doc-body">${renderMarkdown(entry.markdown)}</div>${importHint}${members}`;
};

export const createDocsPanel = (panel: HTMLElement, toggle: HTMLButtonElement): { open: (id?: string) => void; close: () => void } => {
  panel.innerHTML = `<div class="docs-head">
  <button type="button" class="docs-back" aria-label="Back" hidden>Back</button>
  <input type="search" class="docs-search" placeholder="Search functions, modules, constants" aria-label="Search documentation" />
  <button type="button" class="docs-close" aria-label="Close documentation">Close</button>
</div>
<div class="docs-content" tabindex="-1"></div>`;
  const search = panel.querySelector<HTMLInputElement>(".docs-search");
  const content = panel.querySelector<HTMLElement>(".docs-content");
  const back = panel.querySelector<HTMLButtonElement>(".docs-back");
  const closeButton = panel.querySelector<HTMLButtonElement>(".docs-close");
  if (!search || !content || !back || !closeButton) {
    throw new Error("docs panel markup missing");
  }
  const history: View[] = [];
  let current: View = { k: "home" };

  const render = (): void => {
    const query = search.value.trim();
    if (current.k === "home") {
      content.innerHTML = query ? searchHtml(query) : homeHtml();
    } else {
      const entry = docEntry(current.id);
      content.innerHTML = entry ? entryHtml(entry) : homeHtml();
    }
    back.hidden = history.length === 0;
    content.scrollTop = 0;
  };

  const show = (view: View): void => {
    history.push(current);
    current = view;
    render();
  };

  const open = (id?: string): void => {
    panel.hidden = false;
    toggle.setAttribute("aria-expanded", "true");
    if (id) {
      search.value = "";
      show({ k: "entry", id });
      content.focus();
    } else {
      render();
      search.focus();
    }
  };

  const close = (): void => {
    panel.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
    toggle.focus();
  };

  content.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-doc]") : null;
    const id = target?.dataset.doc;
    if (id) {
      search.value = "";
      show({ k: "entry", id });
    }
  });
  back.addEventListener("click", () => {
    current = history.pop() ?? { k: "home" };
    render();
  });
  search.addEventListener("input", () => {
    if (current.k !== "home") {
      history.push(current);
      current = { k: "home" };
    }
    render();
  });
  closeButton.addEventListener("click", close);
  panel.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      close();
    }
  });
  toggle.addEventListener("click", () => (panel.hidden ? open() : close()));
  return { open, close };
};
