import { arrayFunctionDocs, arrayMethodDocs, builtinDocs } from "../../src/service/builtins";
import { guides } from "../../src/service/guides";
import { builtinId, docEntry, guideId, ic10Id, ic10IndexId, memberId, methodId, moduleId, searchDocs, type DocEntry } from "../../src/service/docindex";
import { deviceDocs, deviceId, deviceIndexId, enumDocs, enumId } from "../../src/service/gamedocs";
import { ic10Docs } from "../../src/service/ic10docs";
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
  const enums = enumDocs.filter((e) => !e.id).map((e) => link(enumId(e.name), e.name, e.summary)).join("");
  const gameIdEnums = enumDocs.filter((e) => e.id).map((e) => link(enumId(e.name), e.name, e.summary)).join("");
  const deviceIndex = link(deviceIndexId, "Device types", docEntry(deviceIndexId)?.summary ?? "");
  const ic10Index = link(ic10IndexId, "IC10 instructions", docEntry(ic10IndexId)?.summary ?? "");
  return `<p class="doc-intro">The language reference explains Solder chapter by chapter. Below it are the standard library, the built-in functions, the array methods, the game's enums and every device type. Hover over a name in the editor, or over an instruction in the IC10 output, or press F1 to open its article here.</p>
<h3>Language reference</h3><ul class="doc-list">${guideLinks}</ul>
<h3>Standard library</h3><ul class="doc-list">${modules}</ul>
<h3>Built-in functions</h3><ul class="doc-list">${builtins}</ul>
<h3>Array methods</h3><ul class="doc-list">${methods}</ul>
<h3>Enums</h3><ul class="doc-list">${enums}</ul>
<h3>Game id enums</h3><ul class="doc-list">${gameIdEnums}</ul>
<h3>Device types</h3><ul class="doc-list">${deviceIndex}</ul>
<h3>IC10 instructions</h3><ul class="doc-list">${ic10Index}</ul>`;
};

const searchHtml = (query: string): string => {
  const ranked = searchDocs(query);
  if (ranked.length === 0) {
    return `<p class="doc-intro">Nothing matches "${escapeHtml(query)}". Try a shorter word, like "pressure" or "celsius".</p>`;
  }
  return `<ul class="doc-list">${ranked.map((e) => link(e.id, e.title, e.summary, e.section === "module" || e.section === "guide" ? undefined : e.signature)).join("")}</ul>`;
};

const entryHtml = (entry: DocEntry): string => {
  if (entry.id === deviceIndexId) {
    const byLetter = new Map<string, typeof deviceDocs>();
    for (const doc of deviceDocs) {
      const letter = doc.label.charAt(0).toUpperCase();
      byLetter.set(letter, [...(byLetter.get(letter) ?? []), doc]);
    }
    const groups = [...byLetter.entries()].map(([letter, docs]) => `<h3>${escapeHtml(letter)}</h3><ul class="doc-list">${docs.map((d) => link(deviceId(d.label), d.label, d.info.name)).join("")}</ul>`).join("");
    return `<div class="doc-crumbs"><span class="doc-crumb-text">Game data</span></div><h2 class="doc-title">Device types</h2><div class="doc-body">${renderMarkdown(entry.markdown)}</div>${groups}`;
  }
  if (entry.id === ic10IndexId) {
    const groups = ic10Docs
      .map((d) => link(ic10Id(d.name), d.name, d.description, d.example))
      .join("");
    return `<div class="doc-crumbs"><span class="doc-crumb-text">IC10 output</span></div><h2 class="doc-title">IC10 instructions</h2><div class="doc-body">${renderMarkdown(entry.markdown)}</div><ul class="doc-list">${groups}</ul>`;
  }
  const crumbs =
    entry.section === "member" && entry.module
      ? `<button type="button" class="doc-crumb" data-doc="${moduleId(entry.module)}">std.${escapeHtml(entry.module)}</button>`
      : entry.section === "builtin"
        ? `<span class="doc-crumb-text">Built-in function</span>`
        : entry.section === "method"
          ? `<span class="doc-crumb-text">Array method</span>`
          : entry.section === "guide"
            ? `<span class="doc-crumb-text">Language reference</span>`
            : entry.section === "enum"
              ? `<span class="doc-crumb-text">${enumDocs.find((e) => e.name === entry.title)?.id ? "Game id enum" : "Game enum"}</span>`
              : entry.section === "device"
                ? `<button type="button" class="doc-crumb" data-doc="${deviceIndexId}">Device types</button>`
                : entry.section === "ic10"
                  ? `<button type="button" class="doc-crumb" data-doc="${ic10IndexId}">IC10 instructions</button>`
                  : `<span class="doc-crumb-text">Module</span>`;
  const usage =
    entry.section === "module" && entry.module
      ? `<pre class="doc-code"><code>${highlightSolder(`import std.${entry.module}`)}</code></pre>`
      : entry.signature && entry.section !== "enum" && entry.section !== "device"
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
          const types = items.filter((m) => m.kind === "struct");
          return list("Types", types) + list("Functions", functions) + list("Constants", constants);
        })()
      : "";
  const importHint = entry.section === "member" && entry.module ? `<p class="doc-import">Import with <code>import std.${escapeHtml(entry.module)}</code> and call as <code>${escapeHtml(entry.title)}</code>, or <code>import std.${escapeHtml(entry.title)}</code> to use it unqualified.</p>` : "";
  const chapter = guides.findIndex((g) => guideId(g.id) === entry.id);
  const next = chapter >= 0 ? guides[chapter + 1] : undefined;
  const nextLink = next ? `<button type="button" class="doc-next" data-doc="${guideId(next.id)}">Next: ${escapeHtml(next.title)}</button>` : "";
  const wiki = entry.externalUrl ? `<div class="doc-links"><a class="doc-open" href="${escapeHtml(entry.externalUrl)}" target="_blank" rel="noopener noreferrer">Stationeers Wiki ↗</a></div>` : "";
  return `<div class="doc-crumbs">${crumbs}</div><h2 class="doc-title">${escapeHtml(entry.title)}</h2>${usage}<div class="doc-body">${renderMarkdown(entry.markdown)}</div>${importHint}${members}${wiki}${nextLink}`;
};

export const createDocsPanel = (panel: HTMLElement, toggle: HTMLButtonElement, onOpen: () => void): { open: (id?: string) => void; close: () => void } => {
  panel.innerHTML = `<div class="docs-head">
  <button type="button" class="docs-home" aria-label="Go to documentation home">Home</button>
  <button type="button" class="docs-back" aria-label="Back" hidden>Back</button>
  <input type="search" class="docs-search" placeholder="Search the language, library, enums, devices and IC10 instructions" aria-label="Search documentation" />
  <button type="button" class="docs-close" aria-label="Close documentation">Close</button>
</div>
<div class="docs-content" tabindex="-1"></div>`;
  const search = panel.querySelector<HTMLInputElement>(".docs-search");
  const content = panel.querySelector<HTMLElement>(".docs-content");
  const home = panel.querySelector<HTMLButtonElement>(".docs-home");
  const back = panel.querySelector<HTMLButtonElement>(".docs-back");
  const closeButton = panel.querySelector<HTMLButtonElement>(".docs-close");
  if (!search || !content || !home || !back || !closeButton) {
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
    onOpen();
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
  home.addEventListener("click", () => {
    search.value = "";
    history.length = 0;
    current = { k: "home" };
    render();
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
