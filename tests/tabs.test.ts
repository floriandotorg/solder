import { expect, test } from "bun:test";
import { parseStoredTabs, uniqueName } from "../web/src/tab-store";

const fallback = { id: "f", name: "thermostat", source: "fn main() { yield }" };

test("stored tabs are restored with their active tab", () => {
  const stored = { tabs: [{ id: "a", name: "one", source: "x" }, { id: "b", name: "two", source: "y" }], active: "b" };
  expect(parseStoredTabs(JSON.stringify(stored), null, fallback)).toEqual(stored);
  expect(parseStoredTabs(JSON.stringify({ ...stored, active: "gone" }), null, fallback).active).toBe("a");
});

test("the single program of older versions becomes the first tab", () => {
  expect(parseStoredTabs(null, "fn main() { halt }", fallback)).toEqual({ tabs: [{ id: "f", name: "main", source: "fn main() { halt }" }], active: "f" });
  expect(parseStoredTabs(null, null, fallback)).toEqual({ tabs: [fallback], active: "f" });
});

test("broken or empty storage falls back to one tab", () => {
  expect(parseStoredTabs("{not json", null, fallback)).toEqual({ tabs: [fallback], active: "f" });
  expect(parseStoredTabs(JSON.stringify({ tabs: [], active: "x" }), null, fallback)).toEqual({ tabs: [fallback], active: "f" });
});

test("new tab names do not repeat", () => {
  expect(uniqueName([], "untitled")).toBe("untitled");
  expect(uniqueName(["untitled", "untitled 2"], "untitled")).toBe("untitled 3");
  expect(uniqueName(["shared"], "thermostat")).toBe("thermostat");
});
