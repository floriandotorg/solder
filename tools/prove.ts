import { searchFunction } from "../src/opt/superopt";

type Claim = { name: string; domain: number[][]; target: (x: number[]) => number; clamp?: boolean; pool: number[] };

const range = (a: number, b: number): number[] => Array.from({ length: b - a }, (_, n) => a + n);
const product = (...sets: number[][]): number[][] => sets.reduce<number[][]>((acc, set) => acc.flatMap((prefix) => set.map((v) => [...prefix, v])), [[]]);

const claims: Claim[] = [
  { name: "growlight: (t + 1) % 1200 needs more than one instruction", domain: range(0, 1200).map((t) => [t]), target: ([t = 0]) => (t + 1) % 1200, pool: [0, 1, -1, 2, 600, 1200, 1199, 1201] },
  { name: "growlight: lamps.On <- t < 600 needs one instruction", domain: range(0, 1200).map((t) => [t]), target: ([t = 0]) => (t < 600 ? 1 : 0), clamp: true, pool: [0, 1, -1, 600, 599, 601, 1200] },
  { name: "blinker: n > 1 with decrement needs one instruction", domain: range(-2, 8).map((n) => [n]), target: ([n = 0]) => (n - 1 > 0 ? 1 : 0), pool: [0, 1, -1, 2, 3, 5] },
  {
    name: "pump: clamp(10 * x, 0, 100) needs more than one instruction",
    domain: [-1, 0, 0.5, 1, 3.3, 7, 10, 12, 100].map((x) => [x]),
    target: ([x = 0]) => Math.min(Math.max(10 * x, 0), 100),
    pool: [0, 1, 10, 100, 0.1, 1000],
  },
  {
    name: "vents: On <- p < 101.325 needs one instruction",
    domain: [0, 50, 101, 101.324, 101.325, 101.326, 102, 500].map((x) => [x]),
    target: ([p = 0]) => (p < 101.325 ? 1 : 0),
    clamp: true,
    pool: [0, 1, 101.325, 102.325, 100.325],
  },
  {
    name: "generator: hysteresis step needs more than one instruction",
    domain: product([0, 1], [0, 0.1, 0.19999, 0.2, 0.5, 0.9, 0.90001, 1]),
    target: ([on = 0, r = 0]) => (r < 0.2 ? 1 : r > 0.9 ? 0 : on),
    pool: [0, 1, 0.2, 0.9],
  },
];

for (const claim of claims) {
  const width = claim.domain[0]?.length ?? 0;
  const sources = Array.from({ length: width }, (_, n) => ({ operand: { k: "v" as const, id: n }, values: claim.domain.map((x) => x[n] ?? NaN) }));
  const target = claim.domain.map((x) => {
    const v = claim.target(x);
    return claim.clamp ? Math.trunc(Math.min(Math.max(v, 0), 1)) : v;
  });
  const found = searchFunction(sources, target, claim.pool, claim.clamp ?? false);
  console.log(`${claim.name}: ${found ? `found ${found.cost}-instruction form ${found.op ?? "(operand)"} ${found.args.map((a) => (a.k === "c" ? a.v : `x${a.id}`)).join(" ")}` : "no form with at most one instruction exists"}`);
}
