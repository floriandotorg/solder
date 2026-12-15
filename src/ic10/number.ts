const POW10: bigint[] = [
  11529215046068469760n, 14411518807585587200n, 18014398509481984000n, 11258999068426240000n, 14073748835532800000n, 17592186044416000000n, 10995116277760000000n, 13743895347200000000n, 17179869184000000000n, 10737418240000000000n,
  13421772800000000000n, 16777216000000000000n, 10485760000000000000n, 13107200000000000000n, 16384000000000000000n, 14757395258967641293n, 11805916207174113035n, 9444732965739290428n, 15111572745182864686n, 12089258196146291749n,
  9671406556917033399n, 15474250491067253438n, 12379400392853802751n, 9903520314283042201n, 15845632502852867522n, 12676506002282294018n, 10141204801825835215n, 16225927682921336344n, 12980742146337069075n, 10384593717069655260n,
];
const EXP10 = [4, 7, 10, 14, 17, 20, 24, 27, 30, 34, 37, 40, 44, 47, 50];
const POW10BY16: bigint[] = [
  10240000000000000000n, 11368683772161602974n, 12621774483536188886n, 14012984643248170708n, 15557538194652854266n, 17272337110188889248n, 9588073174409622172n, 10644899600020376798n, 11818212630765741798n, 13120851772591970216n,
  14567071740625403792n, 16172698447808779622n, 17955302187076837696n, 9967194951097567532n, 11065809325636130658n, 12285516299433008778n, 13639663065038175358n, 15143067982934716296n, 16812182738118149112n, 9332636185032188787n,
  10361307573072618722n, 16615349947311448416n, 14965776766268445891n, 13479973333575319909n, 12141680576410806707n, 10936253623915059637n, 9850501549098619819n, 17745086042373215136n, 15983352577617880260n, 14396524142538228461n,
  12967236152753103031n, 11679847981112819795n, 10520271803096747049n, 9475818434452569218n, 17070116948172427008n, 15375394465392026135n, 13848924157002783096n, 12474001934591998882n, 11235582092889474480n, 10120112665365530972n,
  18230774251475056952n, 16420821625123739930n,
];
const EXP10BY16 = [54, 107, 160, 213, 266, 319, 373, 426, 479, 532, 585, 638, 691, 745, 798, 851, 904, 957, 1010, 1064, 1117];
const M64 = (1n << 64n) - 1n;
const TOP = 1n << 63n;

const mul64Lossy = (a: bigint, b: bigint, exp: { v: number }): bigint => {
  const ah = a >> 32n;
  const al = a & 0xffffffffn;
  const bh = b >> 32n;
  const bl = b & 0xffffffffn;
  let n = (ah * bh + ((ah * bl) >> 32n) + ((al * bh) >> 32n)) & M64;
  if ((n & TOP) === 0n) {
    n = (n << 1n) & M64;
    --exp.v;
  }
  return n;
};

export const parseGameNumber = (text: string): number | undefined => {
  const match = /^([-+]?)(\d*)(?:\.(\d*))?$/.exec(text);
  if (!match || (match[2] === "" && (match[3] ?? "") === "")) {
    return undefined;
  }
  const negative = match[1] === "-";
  const whole = (match[2] ?? "").replace(/^0+/, "");
  const fraction = match[3] ?? "";
  let digits = whole + fraction;
  let scale = whole.length;
  if (whole.length === 0) {
    const stripped = fraction.replace(/^0+/, "");
    scale = -(fraction.length - stripped.length);
    digits = stripped;
  }
  digits = digits.slice(0, 50);
  const total = digits.length;
  let rest = total;
  if (rest === 0) {
    return 0;
  }
  let take = Math.min(rest, 9);
  rest -= take;
  let mantissa = BigInt(digits.slice(0, take));
  if (rest > 0) {
    const first = take;
    take = Math.min(rest, 9);
    rest -= take;
    const factor = (POW10[take - 1] ?? 0n) >> BigInt(64 - (EXP10[take - 1] ?? 0));
    mantissa = ((mantissa & 0xffffffffn) * (factor & 0xffffffffn) + BigInt(digits.slice(first, first + take))) & M64;
  }
  const power = scale - (total - rest);
  const magnitude = Math.abs(power);
  if (magnitude >= 352) {
    return power > 0 ? (negative ? -Infinity : Infinity) : negative ? -0 : 0;
  }
  const exp = { v: 64 };
  for (const shift of [32, 16, 8, 4, 2, 1]) {
    if ((mantissa >> BigInt(64 - shift)) === 0n) {
      mantissa = (mantissa << BigInt(shift)) & M64;
      exp.v -= shift;
    }
  }
  const low = magnitude & 15;
  if (low !== 0) {
    const e = EXP10[low - 1] ?? 0;
    exp.v += power < 0 ? -e + 1 : e;
    mantissa = mul64Lossy(mantissa, POW10[low + (power < 0 ? 15 : 0) - 1] ?? 0n, exp);
  }
  const high = magnitude >> 4;
  if (high !== 0) {
    const e = EXP10BY16[high - 1] ?? 0;
    exp.v += power < 0 ? -e + 1 : e;
    mantissa = mul64Lossy(mantissa, POW10BY16[high + (power < 0 ? 21 : 0) - 1] ?? 0n, exp);
  }
  if ((mantissa & 0x400n) !== 0n) {
    let rounded = (mantissa + 1023n + ((mantissa >> 11n) & 1n)) & M64;
    if (rounded < mantissa) {
      rounded = (rounded >> 1n) | TOP;
      ++exp.v;
    }
    mantissa = rounded;
  }
  exp.v += 1022;
  let bits: bigint;
  if (exp.v <= 0) {
    bits = exp.v === -52 && mantissa >= 9223372036854775896n ? 1n : exp.v > -52 ? mantissa >> BigInt(-exp.v + 11 + 1) : 0n;
  } else {
    bits = exp.v < 2047 ? (BigInt(exp.v) << 52n) + ((mantissa >> 11n) & 0xfffffffffffffn) : 0x7ff0000000000000n;
  }
  if (negative) {
    bits |= TOP;
  }
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, bits);
  return view.getFloat64(0);
};
