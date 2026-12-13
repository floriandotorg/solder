import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { parseStoredTabs, uniqueName } from "./tab-store";

const STORAGE_KEY = "solder.tabs";
const LEGACY_KEY = "solder.source";
const NEW_TAB_NAME = "untitled";

type Tab = { id: string; name: string; state: EditorState; scroll: number };

export type Tabs = {
  activeId: () => string;
  name: (id: string) => string | undefined;
  source: (id: string) => string | undefined;
  setSource: (id: string, source: string) => void;
  open: (name: string, source: string) => void;
  activate: (id: string) => void;
  findBySource: (source: string) => string | undefined;
  renameActive: (name: string) => void;
  save: () => void;
};

type Options = {
  bar: HTMLElement;
  view: EditorView;
  makeState: (source: string) => EditorState;
  emptySource: string;
  fallback: { name: string; source: string };
  confirmClose: (name: string, source: string) => Promise<boolean>;
  onSwitch: () => void;
};

const newId = (): string => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export const createTabs = ({ bar, view, makeState, emptySource, fallback, confirmClose, onSwitch }: Options): Tabs => {
  const stored = parseStoredTabs(localStorage.getItem(STORAGE_KEY), localStorage.getItem(LEGACY_KEY), { id: newId(), ...fallback });
  const tabs: Tab[] = stored.tabs.map((t) => ({ id: t.id, name: t.name, state: makeState(t.source), scroll: 0 }));
  const first = tabs.find((t) => t.id === stored.active) ?? tabs[0];
  if (!first) {
    throw new Error("no tab to show");
  }
  let active: Tab = first;
  view.setState(active.state);

  const stateOf = (tab: Tab): EditorState => (tab === active ? view.state : tab.state);
  const find = (id: string): Tab | undefined => tabs.find((t) => t.id === id);

  const save = (): void => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ tabs: tabs.map((t) => ({ id: t.id, name: t.name, source: stateOf(t).doc.toString() })), active: active.id }));
    localStorage.removeItem(LEGACY_KEY);
  };

  const render = (): void => {
    bar.innerHTML =
      tabs
        .map((t) => {
          const name = escapeHtml(t.name);
          return `<div class="tab${t === active ? " active" : ""}" data-tab="${t.id}"><button type="button" class="tab-name" role="tab" aria-selected="${t === active}" title="${name} (double-click to rename)">${name}</button><button type="button" class="tab-close" aria-label="Close ${name}" title="Close">×</button></div>`;
        })
        .join("") + `<button type="button" class="tab-new" aria-label="New tab" title="New tab">+</button>`;
    bar.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  const show = (tab: Tab): void => {
    if (tab !== active) {
      active.state = view.state;
      active.scroll = view.scrollDOM.scrollTop;
      active = tab;
      view.setState(tab.state);
      view.scrollDOM.scrollTop = tab.scroll;
    }
    render();
    save();
    onSwitch();
    view.focus();
  };

  const activate = (id: string): void => {
    const tab = find(id);
    if (tab && tab !== active) {
      show(tab);
    }
  };

  const open = (name: string, source: string): void => {
    const tab: Tab = { id: newId(), name: uniqueName(tabs.map((t) => t.name), name), state: makeState(source), scroll: 0 };
    tabs.splice(tabs.indexOf(active) + 1, 0, tab);
    show(tab);
  };

  const close = async (id: string): Promise<void> => {
    const tab = find(id);
    if (!tab || !(await confirmClose(tab.name, stateOf(tab).doc.toString()))) {
      return;
    }
    const index = tabs.indexOf(tab);
    tabs.splice(index, 1);
    if (tabs.length === 0) {
      const fresh: Tab = { id: newId(), name: NEW_TAB_NAME, state: makeState(emptySource), scroll: 0 };
      tabs.push(fresh);
      active = fresh;
      view.setState(fresh.state);
      show(fresh);
      return;
    }
    if (tab === active) {
      const next = tabs[Math.min(index, tabs.length - 1)] ?? tabs[0];
      if (next) {
        active = next;
        view.setState(next.state);
        view.scrollDOM.scrollTop = next.scroll;
        show(next);
      }
      return;
    }
    render();
    save();
  };

  const rename = (tab: Tab, element: HTMLElement): void => {
    const input = document.createElement("input");
    input.className = "tab-rename";
    input.value = tab.name;
    input.setAttribute("aria-label", "Tab name");
    input.size = Math.max(6, tab.name.length + 1);
    element.replaceWith(input);
    input.select();
    let done = false;
    const finish = (commit: boolean): void => {
      if (done) {
        return;
      }
      done = true;
      const name = input.value.trim();
      if (commit && name) {
        tab.name = name;
        save();
      }
      render();
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        finish(true);
        view.focus();
      } else if (event.key === "Escape") {
        event.preventDefault();
        finish(false);
        view.focus();
      }
    });
    input.addEventListener("blur", () => finish(true));
    input.addEventListener("input", () => {
      input.size = Math.max(6, input.value.length + 1);
    });
  };

  let dragged = false;

  const reducedMotion = (): boolean => matchMedia("(prefers-reduced-motion: reduce)").matches;

  const reorder = (): void => {
    const order = [...bar.querySelectorAll<HTMLElement>(".tab")].map((element) => element.dataset.tab);
    tabs.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    save();
  };

  const settle = (element: HTMLElement, anchor: Element | null): void => {
    const items = [...bar.querySelectorAll<HTMLElement>(".tab")];
    const before = new Map(items.map((item) => [item, item.getBoundingClientRect().left]));
    element.style.transform = "";
    if (anchor) {
      bar.insertBefore(element, anchor);
      reorder();
    }
    if (reducedMotion()) {
      return;
    }
    for (const item of items) {
      const dx = (before.get(item) ?? 0) - item.getBoundingClientRect().left;
      if (dx !== 0) {
        item.animate([{ transform: `translateX(${dx}px)` }, { transform: "none" }], { duration: 240, easing: "cubic-bezier(0.2, 0.9, 0.3, 1.15)" });
      }
    }
    if (anchor) {
      element.classList.remove("dropped");
      void element.offsetWidth;
      element.classList.add("dropped");
      element.addEventListener("animationend", () => element.classList.remove("dropped"), { once: true });
    }
  };

  bar.addEventListener("pointerdown", (event) => {
    dragged = false;
    const target = event.target instanceof Element ? event.target : null;
    const element = target?.closest<HTMLElement>(".tab");
    if (event.button !== 0 || !element || target?.closest(".tab-close, .tab-rename")) {
      return;
    }
    const startX = event.clientX;
    const startBox = element.getBoundingClientRect();
    const stripe = document.createElement("div");
    stripe.className = "tab-drop";
    let anchor: Element | null = null;
    let limits = { min: 0, max: 0 };

    const move = (moved: PointerEvent): void => {
      if (!dragged) {
        if (Math.abs(moved.clientX - startX) < 5) {
          return;
        }
        dragged = true;
        const barBox = bar.getBoundingClientRect();
        const end = bar.querySelector(".tab-new")?.getBoundingClientRect().left ?? barBox.right;
        limits = { min: barBox.left - startBox.left, max: Math.min(barBox.right, end) - startBox.right };
        element.classList.add("dragging");
        bar.classList.add("reordering");
        bar.append(stripe);
      }
      element.style.transform = `translateX(${Math.min(limits.max, Math.max(limits.min, moved.clientX - startX))}px)`;
      const others = [...bar.querySelectorAll<HTMLElement>(".tab")].filter((other) => other !== element);
      const before = others.find((other) => {
        const box = other.getBoundingClientRect();
        return moved.clientX < box.left + box.width / 2;
      });
      const next = before ?? bar.querySelector<HTMLElement>(".tab-new");
      anchor = next && next !== element.nextElementSibling ? next : null;
      stripe.classList.toggle("shown", anchor !== null);
      if (next instanceof HTMLElement && anchor) {
        stripe.style.left = `${Math.max(0, next.offsetLeft - 1)}px`;
      }
    };

    const finish = (commit: boolean): void => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", drop);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", escape, true);
      if (dragged) {
        stripe.remove();
        element.classList.remove("dragging");
        bar.classList.remove("reordering");
        settle(element, commit ? anchor : null);
      }
    };
    const drop = (): void => finish(true);
    const cancel = (): void => finish(false);
    const escape = (pressed: KeyboardEvent): void => {
      if (pressed.key === "Escape" && dragged) {
        pressed.preventDefault();
        pressed.stopPropagation();
        finish(false);
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", drop);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", escape, true);
  });

  bar.addEventListener("click", (event) => {
    if (dragged) {
      dragged = false;
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest(".tab-new")) {
      open(NEW_TAB_NAME, emptySource);
      return;
    }
    const id = target?.closest<HTMLElement>(".tab")?.dataset.tab;
    if (!id) {
      return;
    }
    if (target?.closest(".tab-close")) {
      void close(id);
    } else if (target?.closest(".tab-name")) {
      activate(id);
    }
  });
  bar.addEventListener("auxclick", (event) => {
    const id = event.target instanceof Element ? event.target.closest<HTMLElement>(".tab")?.dataset.tab : undefined;
    if (event.button === 1 && id) {
      event.preventDefault();
      void close(id);
    }
  });
  bar.addEventListener("dblclick", (event) => {
    const element = event.target instanceof Element ? event.target.closest<HTMLElement>(".tab-name") : null;
    const tab = element ? find(element.closest<HTMLElement>(".tab")?.dataset.tab ?? "") : undefined;
    if (element && tab) {
      rename(tab, element);
    }
  });

  render();

  return {
    activeId: () => active.id,
    name: (id) => find(id)?.name,
    source: (id) => {
      const tab = find(id);
      return tab ? stateOf(tab).doc.toString() : undefined;
    },
    setSource: (id, source) => {
      const tab = find(id);
      if (tab && tab !== active) {
        tab.state = tab.state.update({ changes: { from: 0, to: tab.state.doc.length, insert: source } }).state;
        save();
      }
    },
    open,
    activate,
    findBySource: (source) => tabs.find((t) => stateOf(t).doc.toString() === source)?.id,
    renameActive: (name) => {
      active.name = uniqueName(tabs.filter((t) => t !== active).map((t) => t.name), name);
      render();
      save();
    },
    save,
  };
};
