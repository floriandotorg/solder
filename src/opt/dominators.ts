import { predecessors, reversePostorder, type Func } from "../ir/ir";

export type DomInfo = { idom: Map<number, number>; children: Map<number, number[]>; order: number[] };

export const dominators = (func: Func): DomInfo => {
  const order = reversePostorder(func);
  const index = new Map(order.map((id, n) => [id, n]));
  const preds = predecessors(func);
  const idom = new Map<number, number>([[func.entry, func.entry]]);
  const intersect = (a: number, b: number): number => {
    let x = a;
    let y = b;
    while (x !== y) {
      while ((index.get(x) ?? 0) > (index.get(y) ?? 0)) {
        x = idom.get(x) ?? func.entry;
      }
      while ((index.get(y) ?? 0) > (index.get(x) ?? 0)) {
        y = idom.get(y) ?? func.entry;
      }
    }
    return x;
  };
  for (let changed = true; changed; ) {
    changed = false;
    for (const id of order) {
      if (id === func.entry) {
        continue;
      }
      const processed = (preds.get(id) ?? []).filter((p) => idom.has(p));
      const [first, ...rest] = processed;
      if (first === undefined) {
        continue;
      }
      const candidate = rest.reduce((acc, p) => intersect(acc, p), first);
      if (idom.get(id) !== candidate) {
        idom.set(id, candidate);
        changed = true;
      }
    }
  }
  const children = new Map<number, number[]>();
  for (const [id, parent] of idom) {
    if (id !== parent) {
      children.set(parent, [...(children.get(parent) ?? []), id]);
    }
  }
  return { idom, children, order };
};

export const dominates = (dom: DomInfo, a: number, b: number): boolean => {
  let current = b;
  for (let n = 0; n < 10000; ++n) {
    if (current === a) {
      return true;
    }
    const parent = dom.idom.get(current);
    if (parent === undefined || parent === current) {
      return false;
    }
    current = parent;
  }
  return false;
};
