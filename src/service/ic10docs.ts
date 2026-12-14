import { ic10Instructions, type Ic10Instruction } from "../game/ic10.generated";

/** Documentation articles for the IC10 instructions, generated from the game's own texts in `src/game/ic10.generated.ts`. */

export const ic10Id = (name: string): string => `ic10.${name.toLowerCase()}`;
export const ic10IndexId = "ic10";

export type Ic10Doc = Ic10Instruction & { summary: string; markdown: string; keywords: string };

export const ic10Docs: Ic10Doc[] = ic10Instructions.map((instruction) => ({
  ...instruction,
  summary: instruction.description,
  markdown: instruction.description,
  keywords: `${instruction.name} ic10 instruction ${instruction.example} ${instruction.description}`,
}));

const byName = new Map(ic10Docs.map((d) => [d.name, d]));

/** The documentation of an IC10 instruction by mnemonic, or undefined. */
export const ic10Instruction = (name: string): Ic10Doc | undefined => byName.get(name.toLowerCase());
