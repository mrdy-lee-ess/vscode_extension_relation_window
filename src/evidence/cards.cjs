// Merge only consecutive, already checked citations within one scope and guard.
// Keep the most relevant group's order and show exact source order within each group.
module.exports = function group(rows) {
  const rank = new Map(rows.map((r, i) => [r, i]));
  const sorted = rows.slice().sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  const blocks = [];
  for (const r of sorted) {
    const current = blocks.at(-1),
      p = current?.at(-1);
    if (
      p &&
      p.file === r.file &&
      p.scope === r.scope &&
      p.end + 1 === r.line &&
      current.length < 3 &&
      r.end - current[0].line < 3 &&
      JSON.stringify(p.pp) === JSON.stringify(r.pp)
    )
      current.push(r);
    else blocks.push([r]);
  }
  const order = (group) => Math.min(...group.map((r) => rank.get(r)));
  return blocks.sort((a, b) => order(a) - order(b));
};
