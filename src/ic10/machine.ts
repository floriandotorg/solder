import { game, prefabHash } from "../game";
import { parseGameNumber } from "./number";
import { branchConditions, IcError, insertBits, packAscii6, pureOps, roundHalfEven } from "./semantics";
import { World, type SimDevice } from "./world";

export { makeDevice, World, type SimDevice } from "./world";

const REGISTER_COUNT = 18;
const BROKEN_BRANCHES = new Set(["brapz", "brnaz", "bapzal", "bnazal"]);
const STACK_POINTER = 16;
const RETURN_ADDRESS = 17;
const HOUSING_INDEX = 2147483647;

const constants: Record<string, number> = {
  nan: NaN,
  pinf: Infinity,
  ninf: -Infinity,
  pi: Math.PI,
  tau: Math.PI * 2,
  deg2rad: 0.01745329238474369,
  rad2deg: 57.295780181884766,
  epsilon: Number.MIN_VALUE,
  rgas: 8.31446261815324,
};

const enumConstants = (): Map<string, number> => {
  const result = new Map<string, number>();
  const tables: [string, Record<string, number>][] = [
    ["LogicType", game.logicTypes],
    ["LogicSlotType", game.logicSlotTypes],
    ...Object.entries(game.enums),
  ];
  for (const [prefix, table] of tables) {
    for (const [name, value] of Object.entries(table)) {
      result.set(`${prefix}.${name}`, value);
    }
  }
  return result;
};

const ENUM_CONSTANTS = enumConstants();

type Operand = string;

type Instruction = { op: string; args: Operand[]; line: number };

const preprocess = (line: string): string => {
  const hashIndex = line.indexOf("#");
  let text = hashIndex < 0 ? line : line.slice(0, hashIndex);
  text = text.replace(/STR\("([^"]*)"\)/g, (_m, s: string) => String(packAscii6(s)));
  text = text.replace(/HASH\("([^"]*)"\)/g, (_m, s: string) => String(prefabHash(s)));
  text = text.replace(/%([01_]+)/g, (_m, s: string) => BigInt(`0b${s.replace(/_/g, "")}`).toString());
  text = text.replace(/\$([0-9A-Fa-f_]+)/g, (_m, s: string) => BigInt(`0x${s.replace(/_/g, "")}`).toString());
  return text;
};

export const parseProgram = (source: string): { program: Instruction[]; labels: Map<string, number> } => {
  const lines = source.split("\n");
  const labels = new Map<string, number>();
  const program: Instruction[] = [];
  for (let n = 0; n < lines.length; ++n) {
    const tokens = preprocess(lines[n] ?? "").split(/\s+/).filter((t) => t.length > 0);
    const first = tokens[0];
    if (!first) {
      program.push({ op: "noop", args: [], line: n });
      continue;
    }
    if (tokens.length === 1 && first.length >= 2 && first.endsWith(":")) {
      labels.set(first.slice(0, -1), n);
      program.push({ op: "noop", args: [], line: n });
      continue;
    }
    program.push({ op: first, args: tokens.slice(1), line: n });
  }
  return { program, labels };
};

export class Ic10Machine {
  readonly registers = new Float64Array(REGISTER_COUNT);
  readonly program: Instruction[];
  readonly labels: Map<string, number>;
  readonly aliases = new Map<string, { kind: "r" | "d"; index: number }>();
  readonly defines = new Map<string, number>();
  pc = 0;
  tickCount = 0;
  instructionsExecuted = 0;
  exhaustedBudget = false;
  error: { line: number; kind: string } | undefined;
  sleepRemaining = NaN;
  sleepLast = 0;
  gameTime = 0;

  constructor(
    source: string,
    readonly world: World,
    readonly tickSeconds = 0.5,
  ) {
    const parsed = parseProgram(source);
    this.program = parsed.program;
    this.labels = parsed.labels;
    this.aliases.set("sp", { kind: "r", index: STACK_POINTER });
    this.aliases.set("ra", { kind: "r", index: RETURN_ADDRESS });
    this.aliases.set("db", { kind: "d", index: HOUSING_INDEX });
    for (const instruction of this.program) {
      if (instruction.op === "define") {
        const [name, value] = instruction.args;
        if (name && value !== undefined) {
          this.defines.set(name, this.literal(value) ?? NaN);
        }
      }
    }
  }

  get halted(): boolean {
    return this.error !== undefined || this.pc < 0 || this.pc >= this.program.length || this.program.length === 0;
  }

  tick(runCount = 128): void {
    this.exhaustedBudget = false;
    this.gameTime += this.tickSeconds;
    ++this.tickCount;
    this.world.tick = this.tickCount;
    if (this.halted) {
      return;
    }
    for (let n = 0; n < runCount && this.pc >= 0 && this.pc < this.program.length; ++n) {
      const current = this.pc;
      try {
        this.pc = this.execute(current);
        ++this.instructionsExecuted;
      } catch (e) {
        if (e instanceof IcError) {
          this.error = { line: current, kind: e.kind };
          this.pc = current;
          return;
        }
        throw e;
      }
      if (this.pc < 0) {
        this.pc = -this.pc;
        return;
      }
    }
    this.exhaustedBudget = !this.halted;
  }

  private literal(text: string): number | undefined {
    if (/^[-+]?(\d+\.?\d*|\.\d+)$/.test(text)) {
      return parseGameNumber(text);
    }
    if (text in constants) {
      return constants[text];
    }
    return ENUM_CONSTANTS.get(text) ?? game.logicTypes[text] ?? game.logicSlotTypes[text] ?? game.batchModes[text] ?? game.reagentModes[text];
  }

  private registerIndex(text: string): number | undefined {
    const alias = this.aliases.get(text);
    if (alias?.kind === "r") {
      return alias.index;
    }
    const match = /^(r+)(\d+)$/.exec(text);
    if (!match?.[1] || match[2] === undefined) {
      return undefined;
    }
    let index = Number(match[2]);
    for (let n = 1; n < match[1].length; ++n) {
      index = roundHalfEven(this.registers[index] ?? NaN);
      if (!(index >= 0 && index < REGISTER_COUNT)) {
        throw new IcError("OutOfRegisterBounds");
      }
    }
    if (index >= REGISTER_COUNT) {
      throw new IcError("OutOfRegisterBounds");
    }
    return index;
  }

  private value(text: Operand | undefined): number {
    if (text === undefined) {
      throw new IcError("IncorrectArgumentCount");
    }
    const define = this.defines.get(text);
    if (define !== undefined) {
      return define;
    }
    const register = this.registerIndex(text);
    if (register !== undefined) {
      return this.registers[register] ?? NaN;
    }
    const label = this.labels.get(text);
    if (label !== undefined) {
      return label;
    }
    const literal = this.literal(text);
    if (literal === undefined) {
      throw new IcError("IncorrectVariable");
    }
    return literal;
  }

  private store(text: Operand | undefined, value: number): void {
    const index = text === undefined ? undefined : this.registerIndex(text);
    if (index === undefined) {
      throw new IcError("IncorrectVariable");
    }
    this.registers[index] = value;
  }

  private typed(text: Operand | undefined, table: Record<string, number>): number {
    const direct = text === undefined ? undefined : table[text];
    return direct ?? this.value(text);
  }

  private mode(text: Operand | undefined): number {
    return this.typed(text, game.batchModes);
  }

  private slotType(text: Operand | undefined): number {
    return this.typed(text, game.logicSlotTypes);
  }

  private reagentMode(text: Operand | undefined): number {
    return this.typed(text, game.reagentModes);
  }

  private intValue(text: Operand | undefined): number {
    const v = this.value(text);
    return Number.isNaN(v) ? -2147483648 : Math.trunc(v);
  }

  private device(text: Operand | undefined): SimDevice | undefined {
    if (text === undefined) {
      throw new IcError("IncorrectArgumentCount");
    }
    const alias = this.aliases.get(text);
    if (alias?.kind === "d") {
      return alias.index === HOUSING_INDEX ? this.world.housing : this.world.pins[alias.index];
    }
    if (alias?.kind === "r" || /^r+\d+$/.test(text) || /^[-\d$%]/.test(text) || this.defines.has(text)) {
      return this.byReference(this.value(text));
    }
    const match = /^d(r*)(\d+)$/.exec(text);
    if (!match || match[1] === undefined || match[2] === undefined) {
      throw new IcError("IncorrectVariable");
    }
    let index = Number(match[2]);
    for (let n = 0; n < match[1].length; ++n) {
      index = roundHalfEven(this.registers[index] ?? NaN);
    }
    return index === HOUSING_INDEX ? this.world.housing : this.world.pins[index];
  }

  private byReference(id: number): SimDevice | undefined {
    return this.world.byReference(id);
  }

  private logicType(text: Operand | undefined): number {
    const value = this.typed(text, game.logicTypes);
    if (value === 0) {
      throw new IcError("LogicTypeIsNone");
    }
    return value;
  }

  private jumpTarget(text: Operand | undefined): number {
    const label = text === undefined ? undefined : this.labels.get(text);
    if (label !== undefined) {
      return label;
    }
    const v = this.value(text);
    return Number.isNaN(v) ? 0 : Math.trunc(v);
  }

  private execute(index: number): number {
    const instruction = this.program[index];
    if (!instruction) {
      throw new IcError("Unknown");
    }
    const { op, args } = instruction;
    const a = args;
    const pure = pureOps[op];
    if (pure && op !== "ext") {
      if (a.length !== pure.arity + 1) {
        throw new IcError("IncorrectArgumentCount");
      }
      const target = a[0];
      const inputs = a.slice(1).map((x) => this.value(x));
      this.store(target, pure.eval(inputs));
      return index + 1;
    }
    const branch = this.branch(op);
    if (branch) {
      return this.executeBranch(index, branch, a);
    }
    switch (op) {
      case "noop":
      case "define":
      case "label":
        return index + 1;
      case "alias": {
        const [name, target] = a;
        if (!name || !target) {
          throw new IcError("IncorrectArgumentCount");
        }
        const register = /^r+\d+$/.test(target) ? Number(target.replace(/^r+/, "")) : undefined;
        if (register !== undefined) {
          this.aliases.set(name, { kind: "r", index: register });
        } else if (/^d\d+$/.test(target)) {
          this.aliases.set(name, { kind: "d", index: Number(target.slice(1)) });
        } else {
          const existing = this.aliases.get(target);
          if (!existing) {
            throw new IcError("IncorrectVariable");
          }
          this.aliases.set(name, existing);
        }
        return index + 1;
      }
      case "ext":
        this.store(a[0], pureOps.ext?.eval([this.value(a[1]), this.value(a[2]), this.value(a[3])]) ?? NaN);
        return index + 1;
      case "ins": {
        const register = this.registerIndex(a[0] ?? "");
        if (register === undefined) {
          throw new IcError("IncorrectVariable");
        }
        this.registers[register] = insertBits(this.registers[register] ?? 0, this.value(a[1]), this.value(a[2]), this.value(a[3]));
        return index + 1;
      }
      case "rand":
        this.store(a[0], Math.random());
        return index + 1;
      case "yield":
        return -index - 1;
      case "sleep": {
        if (Number.isNaN(this.sleepRemaining)) {
          this.sleepLast = this.gameTime;
          this.sleepRemaining = this.value(a[0]);
          return -index;
        }
        this.sleepRemaining -= this.gameTime - this.sleepLast;
        if (this.sleepRemaining < 0) {
          this.sleepRemaining = NaN;
          return index + 1;
        }
        this.sleepLast = this.gameTime;
        return -index;
      }
      case "hcf":
        throw new IcError("ChipCatchingFire");
      case "l":
      case "ld": {
        const device = op === "ld" ? this.byReference(this.value(a[1])) : this.device(a[1]);
        this.store(a[0], this.world.read(device, this.logicType(a[2])));
        return index + 1;
      }
      case "s":
      case "sd": {
        const device = op === "sd" ? this.byReference(this.value(a[0])) : this.device(a[0]);
        this.world.write(device, this.logicType(a[1]), this.value(a[2]));
        return index + 1;
      }
      case "ls":
        this.store(a[0], this.world.slotRead(this.device(a[1]), this.intValue(a[2]), this.slotType(a[3])));
        return index + 1;
      case "lr":
        this.store(a[0], this.world.reagentRead(this.device(a[1]), this.reagentMode(a[2]), this.intValue(a[3])));
        return index + 1;
      case "ss":
        this.world.slotWrite(this.device(a[0]), this.intValue(a[1]), this.slotType(a[2]), this.value(a[3]));
        return index + 1;
      case "lb":
        this.store(a[0], this.world.batchRead(this.intValue(a[1]), undefined, this.logicType(a[2]), this.mode(a[3])));
        return index + 1;
      case "lbn":
        this.store(a[0], this.world.batchRead(this.intValue(a[1]), this.intValue(a[2]), this.logicType(a[3]), this.mode(a[4])));
        return index + 1;
      case "lbs":
        this.store(a[0], this.world.batchSlotRead(this.intValue(a[1]), undefined, this.intValue(a[2]), this.slotType(a[3]), this.mode(a[4])));
        return index + 1;
      case "lbns":
        this.store(a[0], this.world.batchSlotRead(this.intValue(a[1]), this.intValue(a[2]), this.intValue(a[3]), this.slotType(a[4]), this.mode(a[5])));
        return index + 1;
      case "sb":
        this.world.batchWrite(this.intValue(a[0]), undefined, this.logicType(a[1]), this.value(a[2]));
        return index + 1;
      case "sbn":
        this.world.batchWrite(this.intValue(a[0]), this.intValue(a[1]), this.logicType(a[2]), this.value(a[3]));
        return index + 1;
      case "sbs":
        this.world.batchSlotWrite(this.intValue(a[0]), this.intValue(a[1]), this.slotType(a[2]), this.value(a[3]));
        return index + 1;
      case "sdse":
      case "sdns": {
        const present = this.deviceOrNull(a[1]) !== undefined;
        this.store(a[0], (op === "sdse") === present ? 1 : 0);
        return index + 1;
      }
      case "push": {
        const sp = roundHalfEven(this.registers[STACK_POINTER] ?? 0);
        this.checkStack(sp);
        this.world.stack[sp] = this.value(a[0]);
        this.registers[STACK_POINTER] = (this.registers[STACK_POINTER] ?? 0) + 1;
        return index + 1;
      }
      case "pop": {
        this.registers[STACK_POINTER] = (this.registers[STACK_POINTER] ?? 0) - 1;
        const sp = roundHalfEven(this.registers[STACK_POINTER] ?? 0);
        this.checkStack(sp);
        this.store(a[0], this.world.stack[sp] ?? 0);
        return index + 1;
      }
      case "peek": {
        const sp = roundHalfEven(this.registers[STACK_POINTER] ?? 0) - 1;
        this.checkStack(sp);
        this.store(a[0], this.world.stack[sp] ?? 0);
        return index + 1;
      }
      case "poke": {
        const address = this.intValue(a[0]);
        this.checkStack(address);
        this.world.stack[address] = this.value(a[1]);
        return index + 1;
      }
      case "get": {
        const memory = this.world.memory(this.device(a[1]));
        const address = this.intValue(a[2]);
        this.checkStack(address, memory.length);
        this.store(a[0], memory[address] ?? 0);
        return index + 1;
      }
      case "put": {
        const memory = this.world.memory(this.device(a[0]));
        const address = this.intValue(a[1]);
        this.checkStack(address, memory.length);
        memory[address] = this.value(a[2]);
        return index + 1;
      }
      case "clr": {
        this.world.memory(this.device(a[0])).fill(0);
        return index + 1;
      }
      default:
        throw new IcError("UnrecognisedInstruction");
    }
  }

  private deviceOrNull(text: Operand | undefined): SimDevice | undefined {
    try {
      return this.device(text);
    } catch {
      return undefined;
    }
  }

  private checkStack(address: number, size = 512): void {
    if (address < 0) {
      throw new IcError("StackUnderFlow");
    }
    if (address >= size) {
      throw new IcError("StackOverFlow");
    }
  }

  private branch(op: string): { relative: boolean; link: boolean; cond: string } | undefined {
    if (op === "j" || op === "jal" || op === "jr") {
      return { relative: op === "jr", link: op === "jal", cond: "always" };
    }
    if (BROKEN_BRANCHES.has(op)) {
      throw new IcError("UnrecognisedInstruction");
    }
    const match = /^b(r?)(dse|dns|nan|ltz|gtz|lez|gez|eqz|nez|apz|naz|lt|gt|le|ge|eq|ne|ap|na)(al)?$/.exec(op);
    if (!match || match[2] === undefined) {
      return undefined;
    }
    return { relative: match[1] === "r", link: match[3] === "al", cond: match[2] };
  }

  private executeBranch(index: number, branch: { relative: boolean; link: boolean; cond: string }, a: Operand[]): number {
    let taken: boolean;
    let targetText: Operand | undefined;
    if (branch.cond === "always") {
      taken = true;
      targetText = a[0];
    } else if (branch.cond === "dse" || branch.cond === "dns") {
      const present = this.deviceOrNull(a[0]) !== undefined;
      taken = branch.cond === "dse" ? present : !present;
      targetText = a[1];
    } else {
      const condition = branchConditions[branch.cond];
      if (!condition) {
        throw new IcError("UnrecognisedInstruction");
      }
      if (a.length !== condition.arity + 1) {
        throw new IcError("IncorrectArgumentCount");
      }
      taken = condition.test(a.slice(0, condition.arity).map((x) => this.value(x)));
      targetText = a[condition.arity];
    }
    if (!taken) {
      return index + 1;
    }
    if (branch.link) {
      this.registers[RETURN_ADDRESS] = index + 1;
    }
    const target = this.jumpTarget(targetText);
    return branch.relative ? index + target : target;
  }
}
