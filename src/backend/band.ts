import { parseGameNumber } from "../ic10/number";
import { approx } from "../ic10/semantics";
import { formatNumber } from "./emit";

export type Band = { center: number; tolerance: number };

const CENTER_STEPS = 4;
const TOLERANCE_STEPS = 12;
const WINDOW = 64;
const WIDEST_TOLERANCE = 0.75;
const SMALLEST_SPAN = 1e-40;
const LARGEST_BOUND = 1e15;
const UNIT_ROUNDOFF = 2 ** -52;
const MAX_DIGITS = 17;

const view = new DataView(new ArrayBuffer(8));

export const stepDouble = (value: number, count: number): number => {
  view.setFloat64(0, value);
  view.setBigInt64(0, view.getBigInt64(0) + BigInt(count));
  return view.getFloat64(0);
};

const outward = (count: number): number[] => Array.from({ length: 2 * count + 1 }, (_, n) => (n % 2 === 0 ? n / 2 : -(n + 1) / 2));

const printable = (value: number): boolean => {
  const text = formatNumber(value);
  return /^\d+(\.\d+)?$/.test(text) && text.replace(".", "").replace(/^0+/, "").length <= MAX_DIGITS && parseGameNumber(text) === value;
};

export const bandIsExact = (low: number, high: number, { center, tolerance }: Band): boolean => {
  const inside = (x: number): boolean => approx(x, center, tolerance);
  const before = stepDouble(high, -WINDOW);
  const after = stepDouble(high, WINDOW);
  if (!(center > low && before > center && tolerance > 0 && tolerance <= WIDEST_TOLERANCE && tolerance * center > SMALLEST_SPAN)) {
    return false;
  }
  if (inside(stepDouble(low, -1)) || !inside(low)) {
    return false;
  }
  for (let n = -WINDOW; n <= WINDOW; ++n) {
    if (inside(stepDouble(high, n)) !== (n <= 0)) {
      return false;
    }
  }
  const slack = (x: number): number => tolerance * x - (x - center);
  return slack(before) >= 4 * UNIT_ROUNDOFF * before && -slack(after) >= 4 * UNIT_ROUNDOFF * after;
};

const searchBand = (low: number, high: number): Band | undefined => {
  if (!(low > 0 && low < high && high <= LARGEST_BOUND && low * LARGEST_BOUND >= 1)) {
    return undefined;
  }
  const middle = Math.sqrt(low * high);
  for (const shift of outward(CENTER_STEPS)) {
    const center = stepDouble(middle, shift);
    const share = (center - low) / center;
    if (!(share > 0) || !printable(center)) {
      continue;
    }
    for (const nudge of outward(TOLERANCE_STEPS)) {
      const band = { center, tolerance: stepDouble(share, nudge) };
      if (bandIsExact(low, high, band) && printable(band.tolerance)) {
        return band;
      }
    }
  }
  return undefined;
};

const found = new Map<string, Band | undefined>();

export const bandTest = (low: number, high: number): Band | undefined => {
  const key = `${low}:${high}`;
  if (!found.has(key)) {
    found.set(key, searchBand(low, high));
  }
  return found.get(key);
};
