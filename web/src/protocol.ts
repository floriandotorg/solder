import type { Level } from "../../src/level";
import type { Diagnostic } from "../../src/service/diagnostics";

export type CompileRequest = { source: string; level: Level };

export type CompiledOutput = { code: string; lines: number; chars: number; ms: number; encoding: string };

export type CompileResponse =
  | { kind: "success"; output: CompiledOutput }
  | { kind: "error"; diagnostic: Diagnostic }
  | { kind: "crash"; message: string };
