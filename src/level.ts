export type Level = 0 | 1 | 2;

export const LEVELS: readonly Level[] = [0, 1, 2];

export const DEFAULT_LEVEL: Level = 1;

let current: Level = DEFAULT_LEVEL;

export const experimental = (): boolean => current >= 2;

export const withLevel = <T>(level: Level, run: () => T): T => {
  const previous = current;
  current = level;
  try {
    return run();
  } finally {
    current = previous;
  }
};
