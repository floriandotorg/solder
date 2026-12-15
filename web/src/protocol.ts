import type { Level } from "../../src/level";
import type { Diagnostic } from "../../src/service/diagnostics";

export type CompileRequest = { id: number; source: string; draftOnly?: boolean; level?: Level };

export type CompiledOutput = { code: string; lines: number; chars: number; ms: number; encoding: string };

export type CompileResponse =
  | { id: number; phase: "draft" | "final"; output: CompiledOutput }
  | { id: number; phase: "error"; diagnostic: Diagnostic }
  | { id: number; phase: "crash"; message: string };
