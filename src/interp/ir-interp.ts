import { IcError, PICK, pickValue, pureOps } from "../ic10/semantics";
import type { World } from "../ic10/world";
import type { BatchRef, DeviceRef, Func, Inst, Operand } from "../ir/ir";

const STEP_LIMIT = 4096;

export class IrInterpreter {
  private readonly values = new Map<number, number>();
  private readonly runner: Generator<void, void, void>;
  halted = false;
  sleepRemaining: number | undefined;
  error: string | undefined;
  private gameTime = 0;

  constructor(
    private readonly func: Func,
    private readonly world: World,
    private readonly tickSeconds = 0.5,
  ) {
    this.runner = this.run();
  }

  tick(): void {
    this.gameTime += this.tickSeconds;
    if (this.halted) {
      return;
    }
    try {
      const step = this.runner.next();
      if (step.done) {
        this.halted = true;
      }
    } catch (e) {
      if (e instanceof IcError) {
        this.halted = true;
        this.error = e.kind;
        return;
      }
      throw e;
    }
  }

  private value(o: Operand): number {
    if (o.k === "c") {
      return o.v;
    }
    const v = this.values.get(o.id);
    if (v === undefined) {
      throw new Error(`variable %${o.id} used before definition`);
    }
    return v;
  }

  private int(o: Operand): number {
    const v = this.value(o);
    return Number.isNaN(v) ? -2147483648 : Math.trunc(v);
  }

  private device(dev: DeviceRef) {
    switch (dev.k) {
      case "pin":
        return this.world.pins[dev.pin];
      case "self":
        return this.world.housing;
      case "ref":
        return this.world.byReference(this.value(dev.id));
    }
  }

  private batchName(batch: BatchRef): number | undefined {
    return batch.name ? this.int(batch.name) : undefined;
  }

  private *run(): Generator<void, void, void> {
    let block = this.func.block(this.func.entry);
    let steps = 0;
    for (;;) {
      for (const inst of block.insts) {
        yield* this.execute(inst);
        if (inst.k === "yield" || inst.k === "sleep") {
          steps = 0;
        }
      }
      if (++steps > STEP_LIMIT) {
        steps = 0;
        yield;
      }
      const t = block.term;
      if (t.k === "halt") {
        return;
      }
      const edge = t.k === "jump" ? t.edge : this.value(t.cond) !== 0 ? t.then : t.else;
      const target = this.func.block(edge.block);
      const args = edge.args.map((a) => this.value(a));
      target.params.forEach((p, n) => this.values.set(p, args[n] ?? NaN));
      block = target;
    }
  }

  private *execute(inst: Inst): Generator<void, void, void> {
    const w = this.world;
    switch (inst.k) {
      case "op": {
        const evaluate = inst.op === PICK ? pickValue : pureOps[inst.op]?.eval;
        if (!evaluate) {
          throw new Error(`unknown op ${inst.op}`);
        }
        this.values.set(inst.dst, evaluate(inst.args.map((a) => this.value(a))));
        return;
      }
      case "rand":
        this.values.set(inst.dst, Math.random());
        return;
      case "load":
        this.values.set(inst.dst, w.read(this.device(inst.dev), this.value(inst.prop)));
        return;
      case "loadSlot":
        this.values.set(inst.dst, w.slotRead(this.device(inst.dev), this.int(inst.slot), this.value(inst.prop)));
        return;
      case "loadReagent":
        this.values.set(inst.dst, w.reagentRead(this.device(inst.dev), this.value(inst.mode), this.int(inst.hash)));
        return;
      case "loadBatch":
        this.values.set(inst.dst, w.batchRead(this.int(inst.batch.hash), this.batchName(inst.batch), this.value(inst.prop), this.value(inst.mode)));
        return;
      case "loadBatchSlot":
        this.values.set(inst.dst, w.batchSlotRead(this.int(inst.batch.hash), this.batchName(inst.batch), this.int(inst.slot), this.value(inst.prop), this.value(inst.mode)));
        return;
      case "devSet":
        this.values.set(inst.dst, this.device(inst.dev) ? 1 : 0);
        return;
      case "get": {
        const memory = w.memory(this.device(inst.dev));
        const address = this.int(inst.addr);
        if (address < 0) {
          throw new IcError("StackUnderFlow");
        }
        if (address >= memory.length) {
          throw new IcError("StackOverFlow");
        }
        this.values.set(inst.dst, memory[address] ?? 0);
        return;
      }
      case "store":
        w.write(this.device(inst.dev), this.value(inst.prop), this.value(inst.value));
        return;
      case "storeSlot":
        w.slotWrite(this.device(inst.dev), this.int(inst.slot), this.value(inst.prop), this.value(inst.value));
        return;
      case "storeBatch":
        w.batchWrite(this.int(inst.batch.hash), this.batchName(inst.batch), this.value(inst.prop), this.value(inst.value));
        return;
      case "storeBatchSlot":
        w.batchSlotWrite(this.int(inst.batch.hash), this.int(inst.slot), this.value(inst.prop), this.value(inst.value));
        return;
      case "put": {
        const memory = w.memory(this.device(inst.dev));
        const address = this.int(inst.addr);
        if (address < 0) {
          throw new IcError("StackUnderFlow");
        }
        if (address >= memory.length) {
          throw new IcError("StackOverFlow");
        }
        memory[address] = this.value(inst.value);
        return;
      }
      case "yield":
        yield;
        return;
      case "sleep": {
        let remaining = this.value(inst.seconds);
        do {
          this.sleepRemaining = remaining;
          yield;
          remaining -= this.tickSeconds;
        } while (remaining >= 0);
        this.sleepRemaining = undefined;
        return;
      }
    }
  }
}
