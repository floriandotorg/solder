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
  entry("bits", "bits(x: num, offset: num, width: num): num", "Extracts `width` bits starting at bit `offset` (the game's `ext`).\n\n```solder\nbits(0xABCD, 4, 8) // => 0xBC\n```"),
  entry("hash", 'hash("PrefabName"): num', 'The game hash of a prefab or any text, computed at compile time. Short names like `"IronOre"` find `ItemIronOre`. The output shows it as `HASH("ItemIronOre")`.\n\n```solder\nhash("ItemIronOre") == hash("IronOre") // => true\n```'),
  entry("str", 'str("TEXT"): num', "Packs up to six ASCII characters into one number for displays that show text.\n\n```solder\nfn main() { self.Setting <- str(\"HELLO\") }\n```"),
];


export const arrayMethodDocs: BuiltinDoc[] = [
  entry("length", "xs.length: num", "The number of elements. After `filter` it counts only the elements that passed.\n\n```solder\n[4, 5, 6].length // => 3\n[4, 5, 6].filter(fn(x) => x > 4).length // => 2\n```"),
  entry("map", "xs.map(f: fn(x) or fn(x, index)): array", "Applies `f` to every element and returns the results. If `f` takes two parameters, the second is the element's index.\n\n```solder\n[1, 2, 3].map(fn(x) => x * 10).sum() // => 60\n[5, 5, 5].map(fn(x, i) => x * i).sum() // => 15\n```"),
  entry("filter", "xs.filter(p: fn(x) -> bool): array", "Keeps the elements for which `p` is true. The array keeps its slots and remembers which elements passed, so filtering never needs memory; reductions like `sum`, `count` and `average` only see the kept elements.\n\n```solder\n[1, 2, 3, 4].filter(fn(x) => x % 2 == 0).sum() // => 6\n```"),
  entry("forEach", "xs.forEach(f: fn(x)): ()", "Runs `f` for every element, for example to write to a list of devices.\n\n```solder\ndevice a: WallLight at d0\ndevice b: WallLight at d1\nfn main() {\n  [a, b].forEach(fn(light) => { light.On <- true })\n}\n```"),
  entry("fold", "xs.fold(initial, f: fn(acc, x) -> acc): acc", "Combines all elements into one value, starting from `initial`. The accumulator can be any value, also a tuple or a struct.\n\n```solder\n[1, 2, 3].fold(100, fn(acc, x) => acc - x) // => 94\n```"),
  entry("reduce", "xs.reduce(f: fn(a, b) -> a): a", "Like `fold`, but starts with the first element. Needs a non-empty, unfiltered array.\n\n```solder\n[2, 3, 4].reduce(fn(a, b) => a * b) // => 24\n```"),
  entry("sum", "xs.sum(): num", "The sum of all (kept) elements. 0 for an empty array.\n\n```solder\n[1, 2, 3].sum() // => 6\n```"),
  entry("product", "xs.product(): num", "The product of all (kept) elements. 1 for an empty array.\n\n```solder\n[2, 3, 4].product() // => 24\n```"),
  entry("min", "xs.min(): num", "The smallest element. Infinity if nothing is left after a filter.\n\n```solder\n[3, 9, 1].min() // => 1\n```"),
  entry("max", "xs.max(): num", "The largest element. Minus infinity if nothing is left after a filter.\n\n```solder\n[3, 9, 1].max() // => 9\n```"),
  entry("average", "xs.average(): num", "The mean of the (kept) elements. `nan` if none are left.\n\n```solder\n[2, 4, 9].average() // => 5\n```"),
  entry("count", "xs.count(p?: fn(x) -> bool): num", "The number of elements, or of the elements for which `p` is true.\n\n```solder\n[5, 6, 7, 8].count(fn(x) => x > 6) // => 2\n```"),
  entry("any", "xs.any(p?: fn(x) -> bool): bool", "Whether `p` holds for at least one element. Without `p`: whether any element is left.\n\n```solder\n[1, 2, 3].any(fn(x) => x > 2) // => true\n```"),
  entry("all", "xs.all(p?: fn(x) -> bool): bool", "Whether `p` holds for every element. True for an empty array.\n\n```solder\n[1, 2, 3].all(fn(x) => x > 0) // => true\n```"),
  entry("none", "xs.none(p?: fn(x) -> bool): bool", "Whether `p` holds for no element.\n\n```solder\n[1, 2, 3].none(fn(x) => x > 5) // => true\n```"),
  entry("contains", "xs.contains(value): bool", "Whether an element equals `value`. Works for numbers, enums and devices.\n\n```solder\n[4, 8, 15].contains(8) // => true\n```"),
  entry("indexOf", "xs.indexOf(value): num", "The index of the first element equal to `value`, or -1.\n\n```solder\n[4, 8, 15].indexOf(15) // => 2\n```"),
  entry("find", "xs.find(p: fn(x) -> bool, default): x", "The first element for which `p` is true, or `default`.\n\n```solder\n[4, 8, 15].find(fn(x) => x > 5, 0) // => 8\n```"),
  entry("first", "xs.first(default?): x", "The first element. After a filter, the first kept element; then a default is required.\n\n```solder\n[4, 8, 15].first() // => 4\n[4, 8, 15].filter(fn(x) => x > 4).first(0) // => 8\n```"),
  entry("last", "xs.last(default?): x", "The last element. After a filter, the last kept element; then a default is required.\n\n```solder\n[4, 8, 15].last() // => 15\n```"),
  entry("reverse", "xs.reverse(): array", "The elements in reverse order.\n\n```solder\n[1, 2, 3].reverse()[0] // => 3\n```"),
  entry("take", "xs.take(n): array", "The first `n` elements. `n` must be known at compile time.\n\n```solder\n[1, 2, 3, 4].take(2).sum() // => 3\n```"),
  entry("drop", "xs.drop(n): array", "All but the first `n` elements. Together with `append` this makes a shift register for the last readings.\n\n```solder\n[1, 2, 3, 4].drop(1).append(5).sum() // => 14\n```"),
  entry("append", "xs.append(value): array", "A new array with `value` added at the end.\n\n```solder\n[1, 2].append(3).length // => 3\n```"),
  entry("prepend", "xs.prepend(value): array", "A new array with `value` added at the front.\n\n```solder\n[1, 2].prepend(0)[0] // => 0\n```"),
  entry("concat", "xs.concat(ys): array", "Both arrays one after the other.\n\n```solder\n[1, 2].concat([3, 4])[3] // => 4\n```"),
  entry("set", "xs.set(index, value): array", "A new array with one element replaced. The index may be a runtime value.\n\n```solder\n[1, 2, 3].set(1, 20).sum() // => 24\n```"),
  entry("zip", "xs.zip(ys): array of (x, y)", "Pairs up elements of two arrays. The result is as long as the shorter one.\n\n```solder\n[1, 2, 3].zip([10, 20, 30]).map(fn(p) => p._0 * p._1).sum() // => 140\n```"),
  entry("withIndex", "xs.withIndex(): array of (index, x)", "Pairs every element with its index.\n\n```solder\n[7, 8].withIndex()[1]._0 // => 1\n```"),
  entry("sort", "xs.sort(): array", "The numbers in ascending order, using a sorting network of `min` and `max`. Use `.reverse()` for descending order.\n\n```solder\n[5, 1, 4].sort()[0] // => 1\n```"),
  entry("index", "xs[i]", "The element at index `i` (counting from 0). A runtime index picks the element without branches; an index outside the array gives the last element.\n\n```solder\n[10, 20, 30][1] // => 20\n```"),
];

export const arrayFunctionDocs: BuiltinDoc[] = [
  entry("range", "range(end) or range(start, end, step?): array", "The whole numbers from `start` (default 0) up to, but not including, `end`. The bounds must be known at compile time.\n\n```solder\nrange(5).sum() // => 10\nrange(2, 8, 2).length // => 3\n```"),
  entry("repeat", "repeat(value, n): array", "An array of `n` copies of `value`, for example the initial state of a history.\n\n```solder\nrepeat(0, 4).length // => 4\n```"),
];

export const builtinDoc = (name: string): BuiltinDoc | undefined => builtinDocs.find((b) => b.name === name) ?? arrayFunctionDocs.find((b) => b.name === name);
