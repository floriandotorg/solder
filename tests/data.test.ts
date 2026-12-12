import { describe, expect, test } from "bun:test";
import { compile } from "../src/compiler";

const evaluate = (expression: string, prelude = ""): string => compile(`${prelude}\nconst R = ${expression}\nfn main() { self.Setting <- R }`, { encodings: false }).code.replace(/^s db Setting /, "");

describe("arrays", () => {
  test("literals, length and indexing", () => {
    expect(evaluate("[4, 5, 6].length")).toBe("3");
    expect(evaluate("[4, 5, 6][1]")).toBe("5");
    expect(evaluate("[[1, 2], [3, 4]][1][0]")).toBe("3");
    expect(evaluate("range(5).sum()")).toBe("10");
    expect(evaluate("range(2, 5).product()")).toBe("24");
    expect(evaluate("range(10, 0, -3).length")).toBe("4");
    expect(evaluate("repeat(7, 3).sum()")).toBe("21");
  });

  test("map, filter, fold and reductions", () => {
    expect(evaluate("[1, 2, 3, 4].filter(fn(x) => x % 2 == 0).map(fn(x) => x * 10).sum()")).toBe("60");
    expect(evaluate("[1, 2, 3].map(fn(x, i) => x * i).sum()")).toBe("8");
    expect(evaluate("[1, 2, 3].fold(100, fn(acc, x) => acc - x)")).toBe("94");
    expect(evaluate("[2, 3, 4].reduce(fn(a, b) => a * b)")).toBe("24");
    expect(evaluate("[3, 9, 1].min() + [3, 9, 1].max()")).toBe("10");
    expect(evaluate("[2, 4, 9].average()")).toBe("5");
    expect(evaluate("[5, 6, 7, 8].filter(fn(x) => x > 5).average()")).toBe("7");
    expect(evaluate("[5, 6, 7, 8].filter(fn(x) => x > 5).length")).toBe("3");
    expect(evaluate("[5, 6, 7, 8].count(fn(x) => x > 6)")).toBe("2");
    expect(evaluate("[5, 6, 7].filter(fn(x) => x > 100).min()")).toBe("pinf");
  });

  test("predicates and searching", () => {
    expect(evaluate("[1, 2, 3].any(fn(x) => x > 2)")).toBe("1");
    expect(evaluate("[1, 2, 3].all(fn(x) => x > 2)")).toBe("0");
    expect(evaluate("[1, 2, 3].none(fn(x) => x > 5)")).toBe("1");
    expect(evaluate("[1, 2, 3].filter(fn(x) => x > 1).all(fn(x) => x > 1)")).toBe("1");
    expect(evaluate("[4, 8, 15].contains(8)")).toBe("1");
    expect(evaluate("[4, 8, 15].filter(fn(x) => x > 10).contains(8)")).toBe("0");
    expect(evaluate("[4, 8, 15].indexOf(15)")).toBe("2");
    expect(evaluate("[4, 8, 15].indexOf(16)")).toBe("-1");
    expect(evaluate("[4, 8, 15].find(fn(x) => x > 5, 0)")).toBe("8");
    expect(evaluate("[4, 8, 15].find(fn(x) => x > 50, -1)")).toBe("-1");
    expect(evaluate("[4, 8, 15].first() + [4, 8, 15].last()")).toBe("19");
    expect(evaluate("[4, 8, 15].filter(fn(x) => x > 4).first(0)")).toBe("8");
  });

  test("building new arrays", () => {
    expect(evaluate("[1, 2, 3].reverse()[0]")).toBe("3");
    expect(evaluate("[1, 2, 3, 4].take(2).sum() * 10 + [1, 2, 3, 4].drop(3).sum()")).toBe("34");
    expect(evaluate("[1, 2].append(3).prepend(0).length")).toBe("4");
    expect(evaluate("[1, 2].concat([3, 4])[3]")).toBe("4");
    expect(evaluate("[1, 2, 3].set(1, 20).sum()")).toBe("24");
    expect(evaluate("[1, 2, 3].zip([10, 20, 30]).map(fn(p) => p._0 * p._1).sum()")).toBe("140");
    expect(evaluate("[7, 8].withIndex()[1]._0")).toBe("1");
    expect(evaluate("[5, 1, 4, 2, 3].sort()[0] * 10 + [5, 1, 4, 2, 3].sort()[4]")).toBe("15");
  });

  test("arrays hold devices, functions and tuples", () => {
    const code = compile("devices lights: WallLight\ndevice a: WallLight at d0\ndevice b: WallLight at d1\nfn main() {\n  [a, b].forEach(fn(l) => { l.On <- true })\n}").code;
    expect(code).toBe("s d0 On 1\ns d1 On 1");
    expect(evaluate("[fn(x) => x + 1, fn(x) => x * 2].fold(5, fn(acc, f) => f(acc))")).toBe("12");
  });

  test("runtime indexing selects without branches", () => {
    const code = compile("fn main() {\n  self.Setting <- [10, 20, 30][self.Setting]\n}").code;
    expect(code.split("\n").length).toBeLessThanOrEqual(6);
  });

  test("array errors", () => {
    expect(() => compile("fn main() { self.Setting <- [1, 2][5] }")).toThrow(/index 5 is outside the array of 2/);
    expect(() => compile("device s: GasSensor at d0\nfn main() { self.Setting <- [1, 2].filter(fn(x) => x > s.Pressure)[0] }")).toThrow(/indexing is not available on a filtered array/);
    expect(() => compile("device s: GasSensor at d0\nfn main() { self.Setting <- (if s.Pressure > 1 { [1, 2] } else { [1, 2, 3] }).sum() }")).toThrow(/arrays of 2 and 3 elements/);
    expect(() => compile("fn main() { self.Setting <- [1, 2].shuffle() }")).toThrow(/arrays have no member 'shuffle'/);
    expect(() => compile("fn main() { self.Setting <- [1, 2].map(fn(x) => x > 1).filter(fn(x) => x + 1).length }")).toThrow(/filter predicate must return bool/);
  });
});

describe("structs", () => {
  const point = "struct Point { x: num, y: num }";

  test("construction, fields and with", () => {
    expect(evaluate("Point(3, 4).y", point)).toBe("4");
    expect(evaluate("Point(y: 4, x: 3).x", point)).toBe("3");
    expect(evaluate("Point(1, 2).with(y: 10).y + Point(1, 2).with(y: 10).x", point)).toBe("11");
  });

  test("destructuring in let and match", () => {
    expect(evaluate("{ let Point(a, b) = Point(3, 4)\n a * b }", point)).toBe("12");
    expect(evaluate("match Point(0, 7) { Point(x: 0, y) => y, Point(x, y) => x + y }", point)).toBe("7");
    expect(evaluate("match Point(2, 7) { Point(x: 0, y) => y, Point(x, y) => x + y }", point)).toBe("9");
  });

  test("structs in arrays, through branches and as loop state", () => {
    expect(evaluate("[Point(1, 2), Point(3, 4)].map(fn(p) => p.x * p.y).sum()", point)).toBe("14");
    const source = `${point}
device s: GasSensor at d0
fn main(p: Point = Point(0, 0)) {
  let next = if s.Pressure > 100 { p.with(x: p.x + 1) } else { p.with(y: p.y + 1) }
  self.Setting <- next.x - next.y
  yield
  main(next)
}`;
    expect(compile(source).code.split("\n").length).toBeLessThanOrEqual(10);
  });

  test("structs from library modules and nested structs", () => {
    expect(evaluate("Line(Point(0, 0), Point(3, 4)).b.x", `${point}\nstruct Line { a: Point, b: Point }`)).toBe("3");
  });

  test("struct errors", () => {
    expect(() => compile(`${point}\nfn main() { self.Setting <- Point(1).x }`)).toThrow(/Point is missing 'y'/);
    expect(() => compile(`${point}\nfn main() { self.Setting <- Point(1, 2).z }`)).toThrow(/Point has no field or method 'z' \(available: x, y\)/);
    expect(() => compile(`${point}\nfn main() { self.Setting <- Point(x: 1, z: 2).x }`)).toThrow(/Point has no field 'z'/);
    expect(() => compile(`${point}\nfn main() { self.Setting <- Point(Color.Red, 2).x }`)).toThrow(/field 'x' of Point must be num/);
    expect(() => compile(`${point}\nfn f(p: Point) = p.x\nfn main() { self.Setting <- f((1, 2)) }`)).toThrow(/must be Point/);
    expect(() => compile(`struct A { x: num, x: num }\nfn main() { }`)).toThrow(/two fields named 'x'/);
  });
});

describe("named arguments and array types", () => {
  test("named arguments fill parameters by name and keep defaults", () => {
    expect(evaluate("f(c: 3, a: 1)", "fn f(a: num, b: num = 10, c: num = 100) = a + b + c")).toBe("14");
    expect(() => compile("fn f(a: num) = a\nfn main() { self.Setting <- f(b: 1) }")).toThrow(/f has no parameter 'b' \(parameters: a\)/);
    expect(() => compile("fn f(a: num, b: num) = a\nfn main() { self.Setting <- f(a: 1, 2) }")).toThrow(/positional arguments must come before named ones/);
  });

  test("array parameter types check every element", () => {
    expect(evaluate("total([1, 2, 3])", "fn total(xs: [num]): num = xs.sum()")).toBe("6");
    expect(() => compile("fn total(xs: [num]) = xs.sum()\nfn main() { self.Setting <- total([1, Color.Red]) }")).toThrow(/must be num/);
    expect(() => compile("fn total(xs: [num]) = xs.sum()\nfn main() { self.Setting <- total(3) }")).toThrow(/must be an array/);
  });
});

describe("currying and placeholders", () => {
  const prelude = "fn add(a: num, b: num) = a + b\nfn mul3(a: num, b: num, c: num) = a * b * c\nfn sub(a: num, b: num) = a - b\nfn scale(x: num, factor: num = 10) = x * factor";

  test("calling with fewer arguments returns a function", () => {
    expect(evaluate("add(1)(2)", prelude)).toBe("3");
    expect(evaluate("{ let inc = add(1)\n inc(5) }", prelude)).toBe("6");
    expect(evaluate("mul3(2)(3)(4)", prelude)).toBe("24");
    expect(evaluate("mul3(2, 3)(4)", prelude)).toBe("24");
    expect(evaluate("mul3(2)(3, 4)", prelude)).toBe("24");
  });

  test("curried functions work with map, fold and function types", () => {
    expect(evaluate("[1, 2, 3].map(add(10)).sum()", prelude)).toBe("36");
    expect(evaluate("twice(add(5), 1)", `${prelude}\nfn twice(f: fn(num) -> num, x: num) = f(f(x))`)).toBe("11");
  });

  test("parameters with defaults are filled instead of curried", () => {
    expect(evaluate("scale(3)", prelude)).toBe("30");
  });

  test("placeholders leave any argument open", () => {
    expect(evaluate("sub(_, 2)(10)", prelude)).toBe("8");
    expect(evaluate("sub(10, _)(2)", prelude)).toBe("8");
    expect(evaluate("[5, 50, 500].map(clamp(_, 0, 100)).sum()")).toBe("155");
    expect(evaluate("mul3(_, 2, _)(3, 4)", prelude)).toBe("24");
  });

  test("named arguments can be fixed first", () => {
    expect(evaluate("[0, 50, 100].map(math.remap(inLo: 0, inHi: 100, outLo: 0, outHi: 1)).sum()", "import std.math")).toBe("1.5");
    expect(evaluate("sub(b: 1)(5)", prelude)).toBe("4");
  });

  test("built-ins curry by their fixed arity", () => {
    expect(evaluate("pow(2)(10)")).toBe("1024");
    expect(evaluate("[1, 4, 9].map(max(5)).sum()")).toBe("19");
  });

  test("currying errors", () => {
    expect(() => compile(`${prelude}\nfn main() { self.Setting <- add(1, 2, 3) }`)).toThrow(/add expects 2 arguments, got 3/);
    expect(() => compile("fn main() { self.Setting <- _ }")).toThrow(/'_' is only allowed as a function argument/);
    expect(() => compile(`${prelude}\nfn main() { self.Setting <- add(1) }`)).toThrow(/found function add \(did you leave out arguments\?/);
  });
});

describe("struct methods and operators", () => {
  const vec = `struct V { x: num, y: num }
impl V {
  fn zero() = V(0, 0)
  fn length(self) = sqrt(self.x * self.x + self.y * self.y)
  fn scaled(self, k: num = 2) = V(self.x * k, self.y * k)
  fn add(self, o: V) = V(self.x + o.x, self.y + o.y)
  fn sub(self, o: V) = V(self.x - o.x, self.y - o.y)
  fn mul(self, k: num) = V(self.x * k, self.y * k)
  fn rmul(self, k: num) = V(self.x * k, self.y * k)
  fn neg(self) = V(-self.x, -self.y)
  fn sumTo(self, n: num, acc: num) = if n <= 0 { acc } else { self.sumTo(n - 1, acc + self.x) }
}`;

  test("instance methods, defaults, static functions", () => {
    expect(evaluate("V(3, 4).length()", vec)).toBe("5");
    expect(evaluate("V(3, 4).scaled().x + V(3, 4).scaled(k: 10).y", vec)).toBe("46");
    expect(evaluate("V.zero().length()", vec)).toBe("0");
    expect(evaluate("V.length(V(6, 8))", vec)).toBe("10");
  });

  test("operators call methods", () => {
    expect(evaluate("(V(1, 2) + V(3, 4)).y", vec)).toBe("6");
    expect(evaluate("(V(5, 5) - V(1, 2)).y", vec)).toBe("3");
    expect(evaluate("(V(1, 2) * 3).y + (2 * V(1, 2)).x", vec)).toBe("8");
    expect(evaluate("(-V(1, 2)).x", vec)).toBe("-1");
    expect(evaluate("(V(1, 1) + V(1, 1) * 2 - V(0, 3)).length()", vec)).toBe("3");
  });

  test("structural equality and custom eq", () => {
    expect(evaluate("V(1, 2) == V(1, 2)", vec)).toBe("1");
    expect(evaluate("V(1, 2) != V(1, 3)", vec)).toBe("1");
    expect(evaluate("(1, 2) == (1, 2)")).toBe("1");
    expect(evaluate("[1, 2] == [1, 3]")).toBe("0");
    expect(evaluate("A(1, 5) == A(1, 9)", "struct A { id: num, noise: num }\nimpl A {\n  fn eq(self, o: A) = self.id == o.id\n}")).toBe("1");
  });

  test("methods as values, curried, in map, and recursive", () => {
    expect(evaluate("[V(3, 4), V(6, 8)].map(V.length).sum()", vec)).toBe("15");
    expect(evaluate("[1, 2, 3].map(V(10, 0).scaled).map(fn(v) => v.x).sum()", vec)).toBe("60");
    expect(evaluate("V(2, 0).sumTo(4, 0)", vec)).toBe("8");
  });

  test("methods with runtime values compile to plain arithmetic", () => {
    const source = `${vec}\ndevice s: GasSensor at d0\nfn main() {\n  let v = V(s.Pressure, s.Temperature) * 2 + V(1, 1)\n  self.Setting <- v.x + v.y\n}`;
    const handWritten = "device s: GasSensor at d0\nfn main() {\n  self.Setting <- (s.Pressure * 2 + 1) + (s.Temperature * 2 + 1)\n}";
    expect(compile(source).lines).toBe(compile(handWritten).lines);
  });

  test("method errors", () => {
    expect(() => compile(`${vec}\nfn main() { self.Setting <- V(1, 2).size() }`)).toThrow(/V has no field or method 'size' \(available: x, y, zero\(\), length\(\)/);
    expect(() => compile(`${vec}\nfn main() { self.Setting <- (V(1, 2) / 2).x }`)).toThrow(/V does not support \/: define a method div\(self, other\)/);
    expect(() => compile(`${vec}\nfn main() { self.Setting <- V(1, 2).zero().x }`)).toThrow(/V.zero has no self parameter/);
    expect(() => compile("struct A { x: num }\nimpl A {\n  fn x(self) = 1\n}\nfn main() { }")).toThrow(/A.x clashes with the field x/);
    expect(() => compile("impl Nope {\n  fn f() = 1\n}\nfn main() { }")).toThrow(/no struct Nope is declared/);
  });
});

describe("compound constants", () => {
  test("constants can be structs, tuples and arrays", () => {
    const prelude = "struct P { x: num, y: num }\nconst HOME = P(3, 4)\nconst PAIR = (1, HOME)\nconst LEVELS = [10, 20, 30].map(fn(v) => v * 2)";
    expect(evaluate("HOME.x + PAIR._1.y + LEVELS[2]", prelude)).toBe("67");
  });

  test("library vectors as constants and in runtime math", () => {
    expect(evaluate("ORIGIN.distance(vector.Vec3(2, 3, 6))", "import std.vector\nconst ORIGIN = vector.Vec3.zero()")).toBe("7");
    const source = "import std.vector.{Vec2}\ndevice s: GasSensor at d0\nfn main() {\n  let v = Vec2(s.Pressure, s.Temperature)\n  self.Setting <- (v * 2 - Vec2(1, 1)).dot(Vec2(1, 0))\n}";
    const handWritten = "device s: GasSensor at d0\nfn main() {\n  self.Setting <- (s.Pressure * 2 - 1) * 1 + (s.Temperature * 2 - 1) * 0\n}";
    expect(compile(source).lines).toBe(compile(handWritten).lines);
  });
});
