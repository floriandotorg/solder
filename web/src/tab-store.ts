import { z } from "zod";

export type StoredTab = { id: string; name: string; source: string };
export type StoredTabs = { tabs: StoredTab[]; active: string };

const storedTabsSchema = z.object({
  tabs: z.array(z.object({ id: z.string(), name: z.string(), source: z.string() })).min(1),
  active: z.string(),
});

export const parseStoredTabs = (raw: string | null, legacySource: string | null, fallback: StoredTab): StoredTabs => {
  if (raw !== null) {
    try {
      const parsed = storedTabsSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        const { tabs, active } = parsed.data;
        return { tabs, active: tabs.some((t) => t.id === active) ? active : (tabs[0]?.id ?? fallback.id) };
      }
    } catch {
      return { tabs: [fallback], active: fallback.id };
    }
  }
  const first = legacySource === null ? fallback : { ...fallback, name: "main", source: legacySource };
  return { tabs: [first], active: first.id };
};

export const uniqueName = (taken: string[], base: string): string => {
  if (!taken.includes(base)) {
    return base;
  }
  let n = 2;
  while (taken.includes(`${base} ${n}`)) {
    ++n;
  }
  return `${base} ${n}`;
};
