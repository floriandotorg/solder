export type BuiltinDoc = { name: string; signature: string; doc: string };

const entry = (name: string, signature: string, doc: string): BuiltinDoc => ({ name, signature, doc });

export const builtinDocs: BuiltinDoc[] = [
  entry("abs", "abs(x: num): num", "The absolute value of `x`.\n\n```solder\nabs(-4) // => 4\n```"),
  entry("sqrt", "sqrt(x: num): num", "The square root of `x`. Negative numbers give `nan`.\n\n```solder\nsqrt(16) // => 4\n```"),
  entry("round", "round(x: num): num", "Rounds to the nearest whole number. Halves round to the even neighbour, like the game.\n\n```solder\nround(2.5) // => 2\nround(3.5) // => 4\n```"),
  entry("trunc", "trunc(x: num): num", "Drops the fractional part, rounding toward zero.\n\n```solder\ntrunc(-2.7) // => -2\n```"),
  entry("ceil", "ceil(x: num): num", "Rounds up to the next whole number.\n\n```solder\nceil(2.1) // => 3\n```"),
  entry("floor", "floor(x: num): num", "Rounds down to the next whole number.\n\n```solder\nfloor(-2.1) // => -3\n```"),
  entry("exp", "exp(x: num): num", "`e` raised to the power `x`.\n\n```solder\nexp(0) // => 1\n```"),
  entry("log", "log(x: num): num", "The natural logarithm of `x`. See `std.math` for `log2`, `log10` and `logBase`.\n\n```solder\nlog(1) // => 0\n```"),
  entry("sin", "sin(radians: num): num", "The sine of an angle in radians. `std.math.sinDeg` takes degrees.\n\n```solder\nsin(0) // => 0\n```"),
  entry("cos", "cos(radians: num): num", "The cosine of an angle in radians.\n\n```solder\ncos(0) // => 1\n```"),
  entry("tan", "tan(radians: num): num", "The tangent of an angle in radians.\n\n```solder\ntan(0) // => 0\n```"),
  entry("asin", "asin(x: num): num", "The arcsine in radians.\n\n```solder\nasin(1) // => 1.5707963267948966\n```"),
  entry("acos", "acos(x: num): num", "The arccosine in radians.\n\n```solder\nacos(1) // => 0\n```"),
  entry("atan", "atan(x: num): num", "The arctangent in radians.\n\n```solder\natan(0) // => 0\n```"),
  entry("atan2", "atan2(y: num, x: num): num", "The angle of the vector `(x, y)` in radians, from -π to π.\n\n```solder\natan2(1, 0) // => 1.5707963267948966\n```"),
  entry("pow", "pow(base: num, exponent: num): num", "`base` raised to `exponent`. The operator `**` does the same.\n\n```solder\npow(2, 10) // => 1024\n```"),
  entry("sgn", "sgn(x: num): num", "The sign of `x`: -1, 0 or 1.\n\n```solder\nsgn(-7) // => -1\n```"),
  entry("min", "min(a: num, b: num, ...): num", "The smallest of two or more numbers.\n\n```solder\nmin(4, 2, 9) // => 2\n```"),
  entry("max", "max(a: num, b: num, ...): num", "The largest of two or more numbers.\n\n```solder\nmax(4, 2, 9) // => 9\n```"),
  entry("clamp", "clamp(x: num, lo: num, hi: num): num", "Limits `x` to the range `[lo, hi]`.\n\n```solder\nclamp(150, 0, 100) // => 100\n```"),
  entry("lerp", "lerp(a: num, b: num, t: num): num", "Linear interpolation from `a` (at `t = 0`) to `b` (at `t = 1`). The game clamps `t` to `[0, 1]`.\n\n```solder\nlerp(10, 20, 0.25) // => 12.5\nlerp(10, 20, 2) // => 20\n```"),
  entry("isnan", "isnan(x: num): bool", "Whether `x` is not a number, for example a missing reading.\n\n```solder\nisnan(0 / 0) // => true\n```"),
  entry("approx", "approx(a: num, b: num, tolerance: num): bool", "Whether `a` and `b` are equal up to a relative tolerance, like the game's `sap`.\n\n```solder\napprox(100, 100.5, 0.01) // => true\n```"),
  entry("rand", "rand(): num", "A random number in `[0, 1)`, new on every call. See `std.random` for ranges, chances and colors.\n\n```solder\nfn main() { self.Setting <- rand() }\n```"),
  entry("num", "num(value: enum | bool): num", "Converts an enum value or a bool to a number. Applying `num` to one of your own enums fixes its encoding to the declared values.\n\n```solder\nnum(true) // => 1\nnum(Color.Red) // => 4\n```"),
  entry("bits", "bits(x: num, offset: num, width: num): num", "Extracts `width` bits starting at bit `offset` (the game's `ext`). `std.bits` has more bit helpers.\n\n```solder\nbits(0xABCD, 4, 8) // => 0xBC\n```"),
  entry("hash", 'hash("PrefabName"): num', 'The game hash of a prefab or any text, computed at compile time. Short names like `"IronOre"` find `ItemIronOre`.\n\n```solder\nhash("ItemIronOre") == hash("IronOre") // => true\n```'),
  entry("str", 'str("TEXT"): num', "Packs up to six ASCII characters into one number for displays that show text.\n\n```solder\nfn main() { self.Setting <- str(\"HELLO\") }\n```"),
];

export const builtinDoc = (name: string): BuiltinDoc | undefined => builtinDocs.find((b) => b.name === name);
