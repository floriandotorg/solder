type Column = "chip" | "side";

const STORAGE_KEY = "solder.widths";
const PANEL_MIN = 260;
const EDITOR_MIN = 320;
const KEY_STEP = 24;

const readStored = (): Partial<Record<Column, number>> => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    if (typeof parsed !== "object" || parsed === null) {
      return {};
    }
    const entries = Object.entries(parsed).filter((entry): entry is [Column, number] => (entry[0] === "chip" || entry[0] === "side") && typeof entry[1] === "number");
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
};

export const setupResizers = (bench: HTMLElement, editor: HTMLElement, panels: { element: HTMLElement; column: Column; label: string }[]): void => {
  const widths = readStored();
  const setWidth = (column: Column, width: number | undefined): void => {
    if (width === undefined) {
      bench.style.removeProperty(`--${column}-width`);
    } else {
      bench.style.setProperty(`--${column}-width`, `${Math.round(width)}px`);
    }
  };
  const visible = (element: HTMLElement): boolean => element.getBoundingClientRect().width > 0;
  const fit = (): void => {
    setWidth("chip", widths.chip);
    setWidth("side", widths.side);
    for (const { element, column } of [...panels].reverse()) {
      const deficit = EDITOR_MIN - editor.getBoundingClientRect().width;
      if (deficit > 0 && visible(element)) {
        setWidth(column, Math.max(PANEL_MIN, element.getBoundingClientRect().width - deficit));
      }
    }
  };
  const save = (): void => localStorage.setItem(STORAGE_KEY, JSON.stringify(widths));
  const resize = (column: Column, element: HTMLElement, width: number): void => {
    const max = element.getBoundingClientRect().width + editor.getBoundingClientRect().width - EDITOR_MIN;
    widths[column] = Math.max(PANEL_MIN, Math.min(width, max));
    setWidth(column, widths[column]);
  };

  for (const { element, column, label } of panels) {
    const handle = document.createElement("div");
    handle.className = "resizer";
    handle.tabIndex = 0;
    handle.setAttribute("role", "separator");
    handle.setAttribute("aria-orientation", "vertical");
    handle.setAttribute("aria-label", `Resize ${label}`);
    handle.title = "Drag to resize, double-click to reset";
    element.append(handle);

    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) {
        return;
      }
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      document.body.classList.add("resizing");
      handle.classList.add("active");
    });
    handle.addEventListener("pointermove", (event) => {
      if (handle.hasPointerCapture(event.pointerId)) {
        resize(column, element, element.getBoundingClientRect().right - event.clientX);
      }
    });
    const finish = (event: PointerEvent): void => {
      if (handle.hasPointerCapture(event.pointerId)) {
        handle.releasePointerCapture(event.pointerId);
      }
      document.body.classList.remove("resizing");
      handle.classList.remove("active");
      save();
    };
    handle.addEventListener("pointerup", finish);
    handle.addEventListener("pointercancel", finish);
    handle.addEventListener("dblclick", () => {
      delete widths[column];
      save();
      fit();
    });
    handle.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
        return;
      }
      event.preventDefault();
      resize(column, element, element.getBoundingClientRect().width + (event.key === "ArrowLeft" ? KEY_STEP : -KEY_STEP));
      save();
    });
  }

  let frame = 0;
  const scheduleFit = (): void => {
    if (!document.body.classList.contains("resizing")) {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    }
  };
  window.addEventListener("resize", scheduleFit);
  new MutationObserver(scheduleFit).observe(bench, { attributeFilter: ["class"] });
  fit();
};
