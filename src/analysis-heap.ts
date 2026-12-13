// Linux / Remote WSL uses the pinned Node runtime. The V8 limit includes
// the young generation, so old space alone must stay below decimal 2 GB.
export const linuxHeap = process.platform === 'linux'
  ? { maxOldGenerationSizeMb: 1824, maxYoungGenerationSizeMb: 48 }
  : undefined;

// An edit partitions both the previous snapshot and the new input. Unlike
// raw syntax, these name sets and dependency graphs cannot be paged. Reserve
// at most a quarter of the guard for this optional optimization. Estimate two
// bytes per source character and 64 bytes per reference in each graph.
export function fitsIncrementalGraphs(counts: { sourceChars: number; references: number }, guard: number) {
  return 2 * counts.sourceChars + 2 * 64 * counts.references <= guard / 4;
}
